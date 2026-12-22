import {
  DEVSPACE_SETUP_SKILL_NAME,
  MAX_WORKSPACES_PER_ORG,
  VERIFY_SHADOW_REF_PREFIX,
  VIRTUAL_SETUP_SKILL_PATH,
  WORKSPACE_ID_PATTERN,
  parseRepoFullName,
  type AuthenticatedPrincipal,
  type WorkspaceMetadata,
} from "@devspace/core";
import { createDb, workspace } from "@devspace/db";
import { createGitHubGateway } from "@devspace/github";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, eq } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import { CONTRACT_INSTRUCTIONS, contractArm, contractLinks, describeCapabilities, loadComputeState, wallFor, withoutFalseRedirect } from "./agent-contract.ts";
import {
  codespacesEnabled,
  decideRoute,
  loadComputeSettings,
  mayUseCodespace,
  runnerStubFor,
  runnerTelemetryId,
  serveInCodespace,
  virtualRead,
  type CodespaceCall,
  type ToolText,
} from "./codespace-routing.ts";
import { machineNeed } from "./machine-commands.ts";
import { recordRepoSetupState } from "./repo-settings.ts";
import { classifyCall, logCostEvent, logRoutingEvent, toLabel, type CallSignal } from "./telemetry.ts";
import { parseStandaloneCommand, tryExecuteWorkerCommand } from "./worker-commands.ts";
import type { WorkspaceDO } from "./workspace-do.ts";
import {
  buildWorkspaceDoName,
  type OpenWorkspaceRpcResult,
  type SerializedWorkspaceFile,
} from "./workspace-rpc.ts";

function getWorkspaceStub(
  env: WorkerEnv,
  organizationId: string,
  workspaceId: string,
): DurableObjectStub<WorkspaceDO> {
  return env.WORKSPACE_DO.getByName(buildWorkspaceDoName(organizationId, workspaceId), {
    locationHint: "enam",
  });
}

function getOrgWorkspaceQuota(env: WorkerEnv): number {
  const parsed = Number(env.MAX_WORKSPACES_PER_ORG ?? "");

  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }

  return MAX_WORKSPACES_PER_ORG;
}

async function checkActiveWorkspaceQuota(env: WorkerEnv, organizationId: string): Promise<string | null> {
  const limit = getOrgWorkspaceQuota(env);

  try {
    const db = createDb(env.DB);

    const rows = await db
      .select({ total: count() })
      .from(workspace)
      .where(and(eq(workspace.organizationId, organizationId), eq(workspace.status, "active")));

    const active = rows[0]?.total ?? 0;

    if (active >= limit) {
      return `Active workspace limit reached (${active}/${limit} for this organization). Reuse an existing workspace_id or delete an old workspace.`;
    }
  } catch (err) {
    logCostEvent({
      event: "workspace.quota_check_skipped",
      organizationId,
      origin: "mcp",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return null;
}

/**
 * With a GitHub App user token a public repo clones fine but can never be pushed
 * unless the app is installed on it, so refuse before any work is done there.
 * A failed lookup does not block: it falls back to the behaviour without the check.
 */
async function checkAppInstalled(
  env: WorkerEnv,
  principal: AuthenticatedPrincipal,
  repoFullName: string,
): Promise<string | null> {
  if (!principal.githubToken) {
    return null;
  }

  const exit = await Effect.runPromiseExit(createGitHubGateway(principal.githubToken).isAppInstalledOn(repoFullName));

  if (exit._tag === "Failure") {
    logCostEvent({
      event: "workspace.install_check_skipped",
      organizationId: principal.organizationId,
      origin: "mcp",
      error: String(exit.cause),
    });

    return null;
  }

  if (exit.value) {
    return null;
  }

  const install = env.GITHUB_APP_SLUG
    ? `Install it on the repository: https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(principal.organizationId)}`
    : "Install the DevSpace GitHub App on the repository";

  return `DevSpace's GitHub App is not installed on ${repoFullName}, so changes made there could never be pushed. ${install}, then call open_workspace again.`;
}

/** AGENTS.md as the side holding the files gave it; `unavailable` says why it could not be read. */
interface AgentsRead {
  readonly content: string | null;
  readonly unavailable?: string;
}

interface ToolCallRecord {
  workspaceId: string | undefined;
  signals: ReadonlyArray<CallSignal>;
  servedBy?: "edge" | "codespace";
  runner?: string;
  /** The reply only says the machine is coming up; nothing ran. */
  waitingForMachine?: boolean;
  /** A one-time notice for the model about this workspace, and how to mark it delivered. */
  notice?: { readonly text: string; readonly take: () => Promise<void> };
}

export type WaitUntilFn = (task: Promise<void>) => void;

function runWaitUntil(waitUntil: WaitUntilFn | undefined, task: Promise<void>): void {
  if (waitUntil) {
    waitUntil(task);

    return;
  }

  void task;
}

export function createDevSpaceMcpServer(
  env: WorkerEnv,
  principal: AuthenticatedPrincipal,
  waitUntil?: WaitUntilFn,
): McpServer {
  const arm = contractArm(env);
  const serverInfo = { name: "devspace", version: "2.0.0" };
  // With the contract off the server is constructed exactly as before.
  const server = arm === "contract" ? new McpServer(serverInfo, { instructions: CONTRACT_INSTRUCTIONS }) : new McpServer(serverInfo);

  /**
   * Contract arm only: the way forward appended to a call that hit something the repository's
   * mode cannot do. A failed lookup leaves the answer as it was.
   */
  const withWall = async <T extends { content: Array<{ type: "text"; text: string }> }>(
    result: T,
    stub: DurableObjectStub<WorkspaceDO>,
    signals: ReadonlyArray<CallSignal>,
  ): Promise<T> => {
    const hit = signals.some((signal) => signal.kind === "machine_needed") ? "machine_command" : signals.some((signal) => signal.kind === "verify") ? "verify" : null;

    if (arm !== "contract" || hit === null) {
      return result;
    }

    const meta = await stub.getMetadata(principal.organizationId);

    if (!meta.ok) {
      return result;
    }

    const state = await loadComputeState(env, {
      organizationId: principal.organizationId,
      userId: meta.metadata.userId,
      repo: meta.metadata.repo,
      hasVerifyWorkflow: meta.metadata.setupState.hasDevspaceWorkflow,
      supportsVerifyCommand: meta.metadata.setupState.supportsVerifyCommand === true,
    });

    const wall = wallFor(state, contractLinks(env), hit);

    if (wall === null) {
      return result;
    }

    // One consistent message: the wall replaces any suggestion it contradicts.
    const content = result.content.map((part) => ({ ...part, text: withoutFalseRedirect(part.text, state) }));

    return { ...result, content: [...content, { type: "text", text: wall }] };
  };

  /**
   * Runs one tool call and emits exactly one `tool.call` event for it, whether it
   * returns, reports an error or throws. Handlers add what they learn to `call`.
   */
  const trackToolCall = async <T extends { readonly isError?: boolean; readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }> }>(
    tool: string,
    workspaceId: string | undefined,
    handler: (call: ToolCallRecord) => Promise<T>,
  ): Promise<T> => {
    const call: ToolCallRecord = { workspaceId, signals: [] };
    const startedAt = Date.now();
    let isError = true;

    try {
      const result = await handler(call);
      isError = result.isError === true;

      if (call.notice) {
        // Shown once: delivered with this result, then cleared on the workspace.
        await call.notice.take().catch(() => undefined);

        return Object.assign({}, result, { content: [{ type: "text" as const, text: call.notice.text }, ...result.content] });
      }

      return result;
    } finally {
      logRoutingEvent({
        event: "tool.call",
        organizationId: principal.organizationId,
        workspaceId: call.workspaceId,
        tool,
        ...classifyCall(call.signals),
        isError,
        elapsedMs: Date.now() - startedAt,
        // Undefined fields are dropped from the JSON line.
        servedBy: call.servedBy,
        runner: call.runner,
        waitingForMachine: call.waitingForMachine,
        arm,
      });

      if (call.workspaceId && call.signals.some((signal) => signal.kind === "pull_request")) {
        logRoutingEvent({
          event: "workspace.pull_request",
          organizationId: principal.organizationId,
          workspaceId: call.workspaceId,
        });
      }
    }
  };

  /**
   * Routes one workspace call (docs/v2-plan.md section 5): returns the Codespace's answer when
   * the Codespace holds the files or this call wakes it, or null to serve it on the edge.
   */
  const routeToCodespace = async (
    call: ToolCallRecord,
    stub: DurableObjectStub<WorkspaceDO>,
    workspaceId: string,
    request: CodespaceCall,
    /** The edge already found a command it cannot run (a `machine_needed` signal): this call needs a machine. */
    discovered?: CallSignal & { readonly kind: "machine_needed" },
  ): Promise<ToolText | null> => {
    const routing = await stub.getRouting(principal.organizationId);

    // Missing or foreign workspaces: the edge gives its usual answer.
    if (!routing.ok) {
      return null;
    }

    const { metadata, ownership } = routing;
    noteNotice(call, stub, ownership.notice ?? null);
    let needsMachine = false;
    let computeMode: "ci" | "codespace" = "ci";
    // One decision feeds both routing and telemetry.
    const need = request.kind === "bash" ? machineNeed(request.command) : null;

    if (need) {
      // A command named only at run time (`$CMD`, `bash script.sh`) may need the machine: in
      // Codespace mode it runs there rather than half-running on the edge first.
      needsMachine = discovered !== undefined || need.needed || need.dynamic;

      // Settings are read only when they could matter: an edge-held workspace and a machine command.
      if (ownership.owner === "edge" && needsMachine && codespacesEnabled(env)) {
        computeMode = (await loadComputeSettings(env, principal.organizationId, metadata.repo)).computeMode;
      }
    }

    const routedCall = request.kind === "bash" ? { kind: "bash" as const, needsMachine } : request.kind === "show_changes" ? { kind: "show_changes" as const } : { kind: "file" as const };
    const route = decideRoute({ owner: ownership.owner, computeMode, codespacesEnabled: codespacesEnabled(env), call: routedCall });

    if (ownership.owner !== "edge" || computeMode === "codespace") {
      call.runner = runnerTelemetryId(env, metadata.userId, metadata.repo);
    }

    if (route === "edge") {
      call.servedBy = "edge";

      return null;
    }

    call.servedBy = "codespace";
    const signals: CallSignal[] = [];

    // Classified by what the command needs, whether it ran or only woke the Codespace. The binary
    // is caller text: only a plain label reaches the event.
    if (need?.needed) {
      signals.push({ kind: "machine_needed", binary: toLabel(need.binary) });
    } else if (discovered) {
      signals.push(discovered);
    }

    // Recorded first, so even a call that fails while waking is classified.
    call.signals = signals;
    const outcome = await serveInCodespace({ env, principal, workspaceId, stub, metadata, ownership }, request);

    // Something learned while waking (the Codespace was deleted, a sync-back was partial) is said now.
    const after = await stub.getRouting(principal.organizationId);

    if (after.ok) {
      noteNotice(call, stub, after.ownership.notice ?? null);
    }

    if (outcome.kind === "edge") {
      // A stop finished syncing the workspace back while this call waited: the edge serves it.
      call.servedBy = "edge";

      return null;
    }

    call.waitingForMachine = outcome.kind === "waiting";

    return outcome.result;
  };

  /** True when this workspace's repository is set to Codespace mode and the mode is available. */
  const inCodespaceMode = async (stub: DurableObjectStub<WorkspaceDO>): Promise<boolean> => {
    const routing = await stub.getRouting(principal.organizationId);

    return routing.ok && codespacesEnabled(env) && (await loadComputeSettings(env, principal.organizationId, routing.metadata.repo)).computeMode === "codespace";
  };

  /** Reads AGENTS.md from the Codespace that holds the workspace, without waking it. */
  const agentsFromCodespace = async (metadata: WorkspaceMetadata, workspaceId: string): Promise<AgentsRead> => {
    // A teammate's open neither reads through the creator's Codespace nor resets its idle timer.
    if (!mayUseCodespace(principal, metadata)) {
      return { content: null, unavailable: "(AGENTS.md is not shown: this workspace's files are in its creator's GitHub Codespace, which only they can use.)" };
    }

    const runner = runnerStubFor(env, metadata.userId, metadata.repo);
    const status = await runner.getRunnerStatus();

    if (!status.connected || !status.ownedWorkspaces.some((entry) => entry.workspaceId === workspaceId && entry.status === "owned")) {
      return { content: null, unavailable: "(AGENTS.md is not shown: this workspace's files are in its stopped Codespace.)" };
    }

    const read = await runner.fileOp({ organizationId: principal.organizationId, workspaceId, userId: principal.userId, operation: { op: "read", path: "AGENTS.md" } });

    return { content: read.ok && read.body.kind === "read" ? read.body.content : null };
  };

  const noteNotice = (call: ToolCallRecord, stub: DurableObjectStub<WorkspaceDO>, notice: string | null): void => {
    if (notice !== null) {
      call.notice = {
        text: notice,
        take: async () => {
          await stub.takeNotice({ organizationId: principal.organizationId, notice });
        },
      };
    }
  };

  server.registerTool(
    "list_repos",
    {
      title: "List GitHub Repositories",
      description:
        "List GitHub repositories accessible to the authenticated user so you can choose a repo for open_workspace.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Maximum repositories to return (default 25)."),
      },
    },
    async ({ limit }) =>
      trackToolCall("list_repos", undefined, async (call) => {
        if (!principal.githubToken) {
          return {
            isError: true,
            content: [{ type: "text", text: "No GitHub token linked to this session. Sign in with GitHub at DevSpace." }],
          };
        }

        const gateway = createGitHubGateway(principal.githubToken);
        const exit = await Effect.runPromiseExit(gateway.listRepos(limit ?? 25));

        if (exit._tag === "Failure") {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed to list repos: ${String(exit.cause)}` }],
          };
        }

        const lines: string[] = [];

        for (const repo of exit.value) {
          lines.push(`${repo.fullName} (${repo.defaultBranch}, ${repo.private ? "private" : "public"}) - ${repo.description}`);
        }

        return {
          content: [
            {
              type: "text",
              text: lines.length > 0 ? lines.join("\n") : "No repositories found.",
            },
          ],
        };
      }),
  );

  server.registerTool(
    "open_workspace",
    {
      title: "Open Edge VFS Workspace",
      description:
        "Hydrate a GitHub repository into a fast Cloudflare Edge Virtual Filesystem (or resume an existing workspace_id). Always reuse the returned workspace_id for read, edit, write, bash, and show_changes.",
      inputSchema: {
        repo: z.string().min(1).describe("GitHub repository in 'owner/repo' format."),
        ref: z.string().optional().describe("Branch, tag, or commit SHA to hydrate (defaults to repo default branch)."),
        branch: z.string().optional().describe("Optional new working branch name to create from ref (defaults to devspace/<workspace_id>)."),
        workspace_id: z
          .string()
          .regex(WORKSPACE_ID_PATTERN, "workspace_id is letters, digits, '_' and '-', starting with a letter or digit, at most 128 characters")
          .optional()
          .describe("Existing workspace_id to resume."),
        task: z.string().optional().describe("Short description of the task you are working on."),
      },
    },
    async ({ repo, ref, branch, workspace_id, task }) =>
      trackToolCall("open_workspace", workspace_id, async (call) => {
        if (env.DEVSPACE_KILL_SWITCH === "true") {
          return {
            isError: true,
            content: [{ type: "text", text: "DevSpace workspace creation is temporarily disabled by circuit breaker." }],
          };
        }

        if (!principal.githubToken) {
          return {
            isError: true,
            content: [{ type: "text", text: "No GitHub token linked to this session. Sign in with GitHub first." }],
          };
        }

        if (branch?.trim().startsWith(VERIFY_SHADOW_REF_PREFIX)) {
          return {
            isError: true,
            content: [
              { type: "text", text: `Branch names under ${VERIFY_SHADOW_REF_PREFIX} are reserved for devspace verify. Choose another branch.` },
            ],
          };
        }

        const parsedRepo = parseRepoFullName(repo);

        if (!parsedRepo) {
          return {
            isError: true,
            content: [{ type: "text", text: `Invalid repo "${repo}". Use "owner/repo".` }],
          };
        }

        const workspaceId = workspace_id ?? `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
        call.workspaceId = workspaceId;
        const stub = getWorkspaceStub(env, principal.organizationId, workspaceId);

        // The gates apply to every workspace this call would create, however it is named: an id the
        // caller made up names nothing yet, and opening it creates a workspace like no id at all.
        const known = workspace_id === undefined ? null : await stub.getMetadata(principal.organizationId);
        const creating = known === null || (!known.ok && known.status === 404);

        if (creating) {
          const quotaError = await checkActiveWorkspaceQuota(env, principal.organizationId);

          if (quotaError) {
            return {
              isError: true,
              content: [{ type: "text", text: quotaError }],
            };
          }

          const installError = await checkAppInstalled(env, principal, parsedRepo.fullName);

          if (installError) {
            return {
              isError: true,
              content: [{ type: "text", text: installError }],
            };
          }
        }

        const operationId = `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        let data: OpenWorkspaceRpcResult = await stub.open({
          operationId,
          workspaceId,
          organizationId: principal.organizationId,
          userId: principal.userId,
          repo: parsedRepo.fullName,
          ref,
          branch,
          task,
          githubToken: principal.githubToken,
          githubLogin: principal.githubLogin,
        });

        if (data.ok && data.needsApiHydration) {
          const gateway = createGitHubGateway(principal.githubToken);
          const snapshotExit = await Effect.runPromiseExit(gateway.hydrateRepo(parsedRepo.fullName, ref));

          if (snapshotExit._tag === "Failure") {
            return {
              isError: true,
              content: [{ type: "text", text: `open_workspace hydration failed: ${String(snapshotExit.cause)}` }],
            };
          }

          const snapshot = snapshotExit.value;
          const files: SerializedWorkspaceFile[] = [];

          for (const [filePath, content] of snapshot.files.entries()) {
            files.push({ path: filePath, content });
          }

          data = await stub.hydrateFromSnapshot({
            operationId,
            workspaceId,
            organizationId: principal.organizationId,
            userId: principal.userId,
            repo: snapshot.repo,
            baseRef: snapshot.baseRef,
            baseSha: snapshot.baseSha,
            branch,
            task,
            skippedFilesCount: snapshot.skippedFilesCount,
            files,
          });
        }

        if (!data.ok || data.needsApiHydration) {
          const message = data.ok ? "Failed to hydrate workspace." : data.error;

          return {
            isError: true,
            content: [{ type: "text", text: `open_workspace failed: ${message}` }],
          };
        }

        const db = createDb(env.DB);
        const now = new Date();

        try {
          await db
            .insert(workspace)
            .values({
              id: workspaceId,
              organizationId: principal.organizationId,
              userId: principal.userId,
              repoFullName: data.metadata.repo,
              baseRef: data.metadata.baseRef,
              baseSha: data.metadata.baseSha,
              branchName: data.metadata.branchName,
              task: task ?? null,
              status: "active",
              dirtyFilesCount: data.diff.files.length,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: workspace.id,
              set: { updatedAt: now, status: "active" },
            });

          // GET /api/repos reads the CI badge from here instead of asking GitHub per repository.
          await recordRepoSetupState(db, principal.organizationId, data.metadata.repo, data.metadata.setupState);
        } catch (err) {
          logCostEvent({
            event: "workspace.open.d1_upsert_failed",
            operationId,
            organizationId: principal.organizationId,
            origin: "mcp",
            error: err instanceof Error ? err.message : String(err),
          });
        }

        const routing = await stub.getRouting(principal.organizationId);
        const owner = routing.ok ? routing.ownership.owner : "edge";

        if (routing.ok) {
          noteNotice(call, stub, routing.ownership.notice ?? null);
        }

        // In Codespace mode the Edge VFS line below is not true for this workspace: say nothing.
        const codespaceMode =
          owner !== "edge" || (codespacesEnabled(env) && (await loadComputeSettings(env, principal.organizationId, data.metadata.repo)).computeMode === "codespace");

        const lines: string[] = [
          `${data.resumed ? "Resumed" : "Opened"} workspace ${workspaceId} for ${data.metadata.repo}`,
          `Base: ${data.metadata.baseRef} (${data.metadata.baseSha.slice(0, 8)}) | Branch: ${data.metadata.branchName}`,
        ];

        if (arm === "baseline" && !codespaceMode) {
          lines.push(
            `Environment: Cloudflare Edge VFS (no local node_modules or native compiler; batch edits in VFS and verify in CI with \`devspace verify [target]\`).`,
          );
        }

        if (data.topLevel.length > 0) {
          lines.push(`Top-level entries: ${data.topLevel.join(", ")}`);
        }

        if (arm === "contract") {
          const state = await loadComputeState(env, {
            organizationId: principal.organizationId,
            userId: data.metadata.userId,
            repo: data.metadata.repo,
            hasVerifyWorkflow: data.metadata.setupState.hasDevspaceWorkflow,
            supportsVerifyCommand: data.metadata.setupState.supportsVerifyCommand === true,
          });

          lines.push(describeCapabilities(state, contractLinks(env)));
        } else if (data.metadata.setupState.hasDevspaceWorkflow) {
          lines.push(`CI Verification: configured (.github/workflows/devspace-verify.yml).`);
        } else {
          lines.push(
            `CI Verification: NOT configured yet. Built-in skill \`${DEVSPACE_SETUP_SKILL_NAME}\` is available. Read \`${VIRTUAL_SETUP_SKILL_PATH}\` if the user wants to configure fast CI verification for this repo.`,
          );
        }

        // AGENTS.md comes from the side that holds the files; the edge copy may be stale.
        const agents: AgentsRead = owner === "edge" ? { content: data.agentsContent ?? null } : await agentsFromCodespace(data.metadata, workspaceId);

        if (agents.content) {
          lines.push("", "--- Loaded AGENTS.md ---", agents.content.slice(0, 4000));
        } else if (agents.unavailable) {
          lines.push("", agents.unavailable);
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
        };
      }),
  );

  server.registerTool(
    "read",
    {
      title: "Read File",
      description: "Read a file from the Edge VFS workspace with line numbers.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1).describe("Relative file path inside the workspace."),
        offset: z.number().int().positive().optional().describe("1-indexed start line."),
        limit: z.number().int().positive().optional().describe("Max lines to return (default 500)."),
      },
    },
    async ({ workspace_id, path, offset, limit }) =>
      trackToolCall("read", workspace_id, async (call) => {
        const stub = getWorkspaceStub(env, principal.organizationId, workspace_id);
        const virtual = virtualRead(path, offset, limit);

        if (virtual) {
          return virtual;
        }

        const routed = await routeToCodespace(call, stub, workspace_id, { kind: "read", path, offset, limit });

        if (routed) {
          return routed;
        }

        const data = await stub.readFile({
          organizationId: principal.organizationId,
          path,
          offset,
          limit,
        });

        if (!data.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: data.error }],
          };
        }

        return { content: [{ type: "text", text: data.content }] };
      }),
  );

  server.registerTool(
    "write",
    {
      title: "Write File",
      description: "Create or overwrite a file in the Edge VFS workspace.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1),
        content: z.string(),
      },
    },
    async ({ workspace_id, path, content }) =>
      trackToolCall("write", workspace_id, async (call) => {
        const stub = getWorkspaceStub(env, principal.organizationId, workspace_id);
        const routed = await routeToCodespace(call, stub, workspace_id, { kind: "write", path, content });

        if (routed) {
          return routed;
        }

        const data = await stub.writeFile({
          organizationId: principal.organizationId,
          path,
          content,
        });

        if (!data.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: data.error }],
          };
        }

        return {
          content: [{ type: "text", text: `Wrote ${data.bytes} bytes to ${data.path}` }],
        };
      }),
  );

  server.registerTool(
    "edit",
    {
      title: "Edit File",
      description: "Replace one or more exact, unique, non-overlapping text blocks in a workspace file.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1),
        edits: z
          .array(
            z.object({
              old_text: z.string().min(1),
              new_text: z.string(),
            }),
          )
          .min(1),
      },
    },
    async ({ workspace_id, path, edits }) =>
      trackToolCall("edit", workspace_id, async (call) => {
        const normalizedEdits = edits.map((item) => ({
          oldText: item.old_text,
          newText: item.new_text,
        }));

        const stub = getWorkspaceStub(env, principal.organizationId, workspace_id);
        const routed = await routeToCodespace(call, stub, workspace_id, { kind: "edit", path, edits: normalizedEdits });

        if (routed) {
          return routed;
        }

        const data = await stub.editFile({
          organizationId: principal.organizationId,
          path,
          edits: normalizedEdits,
        });

        if (!data.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: data.error }],
          };
        }

        return {
          content: [{ type: "text", text: `Applied ${data.appliedCount} edit(s) to ${data.path}` }],
        };
      }),
  );

  server.registerTool(
    "bash",
    {
      title: "Run VFS Shell Command",
      description:
        "Run shell commands in the Edge VFS isolate (supports rg, nl, grep, sed, head, tail, cat, ls, git, gh, and `devspace verify [target]`, `devspace verify --cmd \"<command>\"` to run one command in GitHub Actions, `devspace verify --resume <run_id>`). Heavy local runtimes (pnpm, tsc, vitest, cargo, pytest) redirect to `devspace verify`.",
      inputSchema: {
        workspace_id: z.string().min(1),
        command: z.string().min(1),
      },
    },
    async ({ workspace_id, command }) =>
      trackToolCall("bash", workspace_id, async (call) => {
        const operationId = `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const stub = getWorkspaceStub(env, principal.organizationId, workspace_id);

        // `devspace ...` is DevSpace's own command wherever the files are; everything else,
        // `gh` and `git push` included, runs in the Codespace while it holds the files.
        if (parseStandaloneCommand(command)?.[0] !== "devspace") {
          const routed = await routeToCodespace(call, stub, workspace_id, { kind: "bash", command });

          if (routed) {
            return routed;
          }
        }

        const workerOutput = await tryExecuteWorkerCommand({
          env,
          principal,
          workspaceId: workspace_id,
          stub,
          command,
          operationId,
        });

        if (workerOutput) {
          call.signals = workerOutput.signals;
          const chunks: string[] = [];

          if (workerOutput.stdout.length > 0) {
            chunks.push(workerOutput.stdout.trimEnd());
          }

          if (workerOutput.stderr.length > 0) {
            chunks.push(workerOutput.stderr.trimEnd());
          }

          if (chunks.length === 0) {
            chunks.push(`(exit code ${workerOutput.exitCode})`);
          }

          const result = {
            isError: workerOutput.exitCode !== 0,
            content: [{ type: "text" as const, text: chunks.join("\n") }],
          };

          // A verify that found no CI to run hits a wall; a run's own pass or failure does not.
          const foundNoCi = workerOutput.exitCode !== 0 || workerOutput.stdout.startsWith("verify: no_ci");

          return foundNoCi ? withWall(result, stub, workerOutput.signals) : result;
        }

        const data = await stub.execBash({
          organizationId: principal.organizationId,
          command,
          githubToken: principal.githubToken,
        });

        if (!data.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: data.error }],
          };
        }

        call.signals = data.signals;
        const discovered = data.signals.find((signal): signal is CallSignal & { kind: "machine_needed" } => signal.kind === "machine_needed");

        // The edge found a command it cannot run that routing could not see in advance. In
        // Codespace mode it runs in the Codespace instead of ending in a CI redirect, unless the
        // edge already did something a second run would repeat.
        if (discovered && !data.sideEffects) {
          const routed = await routeToCodespace(call, stub, workspace_id, { kind: "bash", command }, discovered);

          if (routed) {
            return routed;
          }
        }

        const chunks: string[] = [];

        if (discovered && data.sideEffects && (await inCodespaceMode(stub))) {
          chunks.push(
            `[devspace] This command needs the Codespace (${discovered.binary}), but part of it already ran outside it and changed files or GitHub, so it was not run again there (that would repeat those steps). Run the part that needs the machine again; it runs in the Codespace.`,
          );
        }

        if (data.stdout.length > 0) {
          chunks.push(data.stdout.trimEnd());
        }

        if (data.stderr.length > 0) {
          chunks.push(data.stderr.trimEnd());
        }

        if (chunks.length === 0) {
          chunks.push(`(exit code ${data.exitCode})`);
        }

        const result = {
          isError: data.exitCode !== 0,
          content: [{ type: "text" as const, text: chunks.join("\n") }],
        };

        return withWall(result, stub, data.signals);
      }),
  );

  server.registerTool(
    "show_changes",
    {
      title: "Show Workspace Changes",
      description: "Inspect the combined unified diff of all changes made in this workspace against its base commit.",
      inputSchema: {
        workspace_id: z.string().min(1),
      },
    },
    async ({ workspace_id }) =>
      trackToolCall("show_changes", workspace_id, async (call) => {
        const stub = getWorkspaceStub(env, principal.organizationId, workspace_id);
        const routed = await routeToCodespace(call, stub, workspace_id, { kind: "show_changes" });

        if (routed) {
          return routed;
        }

        const data = await stub.getDiff(principal.organizationId);

        if (!data.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: data.error }],
          };
        }

        const { diff } = data;

        runWaitUntil(
          waitUntil,
          (async () => {
            try {
              const db = createDb(env.DB);

              await db
                .update(workspace)
                .set({ dirtyFilesCount: diff.files.length, updatedAt: new Date() })
                .where(eq(workspace.id, workspace_id));
            } catch (err) {
              logCostEvent({
                event: "workspace.show_changes.d1_update_failed",
                organizationId: principal.organizationId,
                origin: "mcp",
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })(),
        );

        if (diff.files.length === 0) {
          return { content: [{ type: "text", text: "No changes in workspace." }] };
        }

        const reviewUrl = `${env.APP_URL.replace(/\/$/, "")}/workspaces/${workspace_id}`;

        const header = [
          `${diff.files.length} file(s) changed (+${diff.totalAdditions} -${diff.totalDeletions}) on ${diff.repo}`,
          `Review diff UI: ${reviewUrl}`,
          "",
          diff.unifiedDiff,
        ].join("\n");

        return {
          content: [{ type: "text", text: header }],
        };
      }),
  );

  return server;
}
