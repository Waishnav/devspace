import {
  DEVSPACE_SETUP_SKILL_NAME,
  MAX_WORKSPACES_PER_ORG,
  VERIFY_SHADOW_REF_PREFIX,
  VIRTUAL_SETUP_SKILL_PATH,
  parseRepoFullName,
  type AuthenticatedPrincipal,
} from "@devspace/core";
import { createDb, workspace } from "@devspace/db";
import { createGitHubGateway } from "@devspace/github";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, count, eq } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import {
  codespacesEnabled,
  decideRoute,
  loadComputeSettings,
  runnerTelemetryId,
  serveInCodespace,
  virtualRead,
  type CodespaceCall,
  type ToolText,
} from "./codespace-routing.ts";
import { machineNeed } from "./machine-commands.ts";
import { recordRepoSetupState } from "./repo-settings.ts";
import { classifyCall, logCostEvent, logRoutingEvent, type CallSignal } from "./telemetry.ts";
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

interface ToolCallRecord {
  workspaceId: string | undefined;
  signals: ReadonlyArray<CallSignal>;
  servedBy?: "edge" | "codespace";
  runner?: string;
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
  const server = new McpServer({
    name: "devspace",
    version: "2.0.0",
  });

  /**
   * Runs one tool call and emits exactly one `tool.call` event for it, whether it
   * returns, reports an error or throws. Handlers add what they learn to `call`.
   */
  const trackToolCall = async <T extends { readonly isError?: boolean }>(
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
  ): Promise<ToolText | null> => {
    const routing = await stub.getRouting(principal.organizationId);

    // Missing or foreign workspaces: the edge gives its usual answer.
    if (!routing.ok) {
      return null;
    }

    const { metadata, ownership } = routing;
    let needsMachine = false;
    let computeMode: "ci" | "codespace" = "ci";

    if (request.kind === "bash") {
      needsMachine = machineNeed(request.command).needed;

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

    // Classified by what the command needs, whether it ran or only woke the Codespace.
    if (request.kind === "bash") {
      const need = machineNeed(request.command);

      if (need.needed) {
        signals.push({ kind: "machine_needed", binary: need.binary });
      }
    }

    const result = await serveInCodespace(
      { env, principal, workspaceId, stub, metadata, ownership },
      request,
    );

    call.signals = signals;

    return result;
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
        workspace_id: z.string().optional().describe("Existing workspace_id to resume."),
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

        if (!workspace_id) {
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
        const workspaceId = workspace_id ?? `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
      call.workspaceId = workspaceId;
        const stub = getWorkspaceStub(env, principal.organizationId, workspaceId);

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

        const lines: string[] = [
          `${data.resumed ? "Resumed" : "Opened"} workspace ${workspaceId} for ${data.metadata.repo}`,
          `Base: ${data.metadata.baseRef} (${data.metadata.baseSha.slice(0, 8)}) | Branch: ${data.metadata.branchName}`,
          `Environment: Cloudflare Edge VFS (no local node_modules or native compiler; batch edits in VFS and verify in CI with \`devspace verify [target]\`).`,
        ];

        if (data.topLevel.length > 0) {
          lines.push(`Top-level entries: ${data.topLevel.join(", ")}`);
        }

        if (data.metadata.setupState.hasDevspaceWorkflow) {
          lines.push(`CI Verification: configured (.github/workflows/devspace-verify.yml).`);
        } else {
          lines.push(
            `CI Verification: NOT configured yet. Built-in skill \`${DEVSPACE_SETUP_SKILL_NAME}\` is available. Read \`${VIRTUAL_SETUP_SKILL_PATH}\` if the user wants to configure fast CI verification for this repo.`,
          );
        }

        if (data.agentsContent) {
          lines.push("", "--- Loaded AGENTS.md ---", data.agentsContent.slice(0, 4000));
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

          return {
            isError: workerOutput.exitCode !== 0,
            content: [{ type: "text", text: chunks.join("\n") }],
          };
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

        const chunks: string[] = [];

        if (data.stdout.length > 0) {
          chunks.push(data.stdout.trimEnd());
        }

        if (data.stderr.length > 0) {
          chunks.push(data.stderr.trimEnd());
        }

        if (chunks.length === 0) {
          chunks.push(`(exit code ${data.exitCode})`);
        }

        return {
          isError: data.exitCode !== 0,
          content: [{ type: "text", text: chunks.join("\n") }],
        };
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
