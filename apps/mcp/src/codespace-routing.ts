import {
  DEFAULT_REPO_COMPUTE_CONFIG,
  formatReadOutput,
  VIRTUAL_SETUP_SKILL_PATH,
  DEVSPACE_SETUP_SKILL_CONTENT,
  type AuthenticatedPrincipal,
  type ComputeMode,
  type FileOperation,
  type RepoComputeConfig,
  type WorkspaceMetadata,
} from "@devspace/core";
import { createDb, repoRunner } from "@devspace/db";
import type { WorkerEnv } from "./env.ts";
import { machineNeed } from "./machine-commands.ts";
import { getRepoSettings, repoKey } from "./repo-settings.ts";
import type { RepoRunnerDO } from "./repo-runner-do.ts";
import { buildRepoRunnerKey, type ExecRpcResult } from "./repo-runner-rpc.ts";
import { ensureBootstrapRef } from "./runner-bootstrap.ts";
import { logCostEvent, type CallSignal } from "./telemetry.ts";
import type { WorkspaceDO } from "./workspace-do.ts";
import type { WorkspaceOwner, WorkspaceOwnership } from "./workspace-rpc.ts";

// ---------------------------------------------------------------------------
// The routing decision (pure)
// ---------------------------------------------------------------------------

/**
 * - `edge`: the Edge VFS serves it, as in `ci` mode.
 * - `codespace`: the Codespace holds the files and serves it (waking it if it is away).
 * - `wake`: the edge holds the files but this call needs the Codespace: wake it, hand the
 *   workspace in (or resume on its worktree), then serve it there.
 */
export type Route = "edge" | "codespace" | "wake";

export type CallShape =
  | { readonly kind: "file" }
  | { readonly kind: "show_changes" }
  | { readonly kind: "bash"; readonly needsMachine: boolean };

export interface RouteInput {
  readonly owner: WorkspaceOwner;
  readonly computeMode: ComputeMode;
  /** CODESPACES_ENABLED and no kill switch. */
  readonly codespacesEnabled: boolean;
  readonly call: CallShape;
}

/**
 * The awake side owns the files: a call is served by whoever holds them, and the edge hands
 * them over only when a call needs a machine and the user enabled Codespace mode.
 */
export function decideRoute(input: RouteInput): Route {
  if (input.owner === "codespace") {
    return "codespace";
  }

  if (input.owner === "needs_wake") {
    // The edge copy is stale; only the Codespace's worktree is complete.
    return "wake";
  }

  if (input.call.kind === "bash" && input.call.needsMachine && input.computeMode === "codespace" && input.codespacesEnabled) {
    return "wake";
  }

  return "edge";
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/** The Worker's own bounded wait per tool call, safe under MCP host timeouts. */
export const CALL_WAIT_MS = 20_000;
/** Polls start fast (short commands) and back off, so a long command costs few RPCs. */
const pollDelay = (attempt: number) => Math.min(2000, 250 * 2 ** attempt);
const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

/** A tool result, shaped as the MCP SDK's CallToolResult. */
export interface ToolText {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

function text(value: string, isError = false): ToolText {
  return isError ? { isError: true, content: [{ type: "text", text: value }] } : { content: [{ type: "text", text: value }] };
}

export interface RoutingContext {
  readonly env: WorkerEnv;
  readonly principal: AuthenticatedPrincipal;
  readonly workspaceId: string;
  readonly stub: DurableObjectStub<WorkspaceDO>;
  readonly metadata: WorkspaceMetadata;
  readonly ownership: WorkspaceOwnership;
  /** Reported back to the caller's routing telemetry. */
  readonly onSignal: (signal: CallSignal) => void;
}

export function codespacesEnabled(env: WorkerEnv): boolean {
  return env.CODESPACES_ENABLED === "true" && env.DEVSPACE_KILL_SWITCH !== "true";
}

export function runnerStubFor(env: WorkerEnv, userId: string, repo: string): DurableObjectStub<RepoRunnerDO> {
  return env.REPO_RUNNER_DO.getByName(buildRepoRunnerKey(userId, repo));
}

/** The id telemetry uses for a (user, repository)'s runner: the RepoRunnerDO's object id. */
export function runnerTelemetryId(env: WorkerEnv, userId: string, repo: string): string {
  return env.REPO_RUNNER_DO.idFromName(buildRepoRunnerKey(userId, repo)).toString();
}

export async function loadComputeSettings(env: WorkerEnv, organizationId: string, repo: string): Promise<RepoComputeConfig> {
  try {
    return await getRepoSettings(createDb(env.DB), organizationId, repo);
  } catch (err) {
    logCostEvent({ event: "routing.settings_lookup_failed", organizationId, origin: "mcp", error: err instanceof Error ? err.message : String(err) });

    // Unknown settings never wake a machine.
    return DEFAULT_REPO_COMPUTE_CONFIG;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function tail(output: string): string {
  const bytes = new TextEncoder().encode(output);

  if (bytes.byteLength <= MAX_TOOL_OUTPUT_BYTES) {
    return output;
  }

  const kept = new TextDecoder().decode(bytes.subarray(bytes.byteLength - MAX_TOOL_OUTPUT_BYTES));

  return `[devspace] ... ${bytes.byteLength - MAX_TOOL_OUTPUT_BYTES} earlier bytes of output omitted ...\n${kept}`;
}

/** Registers the D1 mirror row for this (organization, user, repository), so list views can show it. */
export async function registerRepoRunnerRow(env: WorkerEnv, organizationId: string, userId: string, repo: string, machine: string): Promise<void> {
  const now = new Date();

  try {
    await createDb(env.DB)
      .insert(repoRunner)
      .values({
        id: `rr_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        organizationId,
        userId,
        repoFullName: repoKey(repo),
        machine,
        state: "not_created",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [repoRunner.organizationId, repoRunner.userId, repoRunner.repoFullName],
        set: { machine, updatedAt: now },
      });
  } catch (err) {
    logCostEvent({ event: "routing.repo_runner_register_failed", organizationId, origin: "mcp", error: err instanceof Error ? err.message : String(err) });
  }
}

export type WakeOutcome =
  | { readonly ok: true; readonly runner: DurableObjectStub<RepoRunnerDO> }
  | { readonly ok: false; readonly result: ToolText };

export interface WakeOptions {
  readonly env: WorkerEnv;
  readonly principal: AuthenticatedPrincipal;
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly metadata: WorkspaceMetadata;
  readonly ownership: WorkspaceOwnership;
  readonly deadline: number;
}

/**
 * Gets the workspace into the Codespace within the deadline: start it if the runner is away,
 * wait for the runner by polling (the Worker waits, never a Durable Object), then hand the
 * workspace in or resume on its worktree. Starts a Codespace at most once per call.
 */
export async function wakeAndClaim(options: WakeOptions): Promise<WakeOutcome> {
  const { env, principal, metadata } = options;
  const startedAt = Date.now();

  if (!codespacesEnabled(env)) {
    return { ok: false, result: text("Codespace mode is disabled on this DevSpace server right now, and this workspace's files are held by its Codespace. Try again later.", true) };
  }

  // A Codespace belongs to one GitHub user; nobody else's call may use or bill it.
  if (principal.userId !== metadata.userId) {
    return {
      ok: false,
      result: text("This workspace's files are in its creator's GitHub Codespace, which only they can use. Ask them to continue, or open your own workspace.", true),
    };
  }

  if (!principal.githubToken) {
    return { ok: false, result: text("No GitHub token linked to this session. Sign in with GitHub at DevSpace.", true) };
  }

  const runner = runnerStubFor(env, metadata.userId, metadata.repo);
  let status = await runner.getRunnerStatus();

  if (!status.connected) {
    const settings = await loadComputeSettings(env, options.organizationId, metadata.repo);
    await registerRepoRunnerRow(env, options.organizationId, metadata.userId, metadata.repo, settings.codespaceMachine);
    let ref = metadata.baseRef;
    let devcontainerPath: string | undefined;

    // Only a Codespace that has to be created needs the bootstrap branch.
    if (status.codespaceName === null) {
      const bootstrap = await ensureBootstrapRef(env, principal.githubToken, metadata.repo);

      if (!bootstrap.ok) {
        return { ok: false, result: text(`Could not prepare a Codespace for ${metadata.repo}: ${bootstrap.error}`, true) };
      }

      ref = bootstrap.ref;
      devcontainerPath = bootstrap.devcontainerPath;
    }

    const started = await runner.ensureStarted({
      operationId: `op_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      userId: metadata.userId,
      repo: metadata.repo,
      githubToken: principal.githubToken,
      ref,
      ...(devcontainerPath === undefined ? {} : { devcontainerPath }),
      machine: settings.codespaceMachine,
      idleMinutes: settings.codespaceIdleMinutes,
      retentionDays: settings.codespaceRetentionDays,
      dailyHoursCap: settings.codespaceDailyHoursCap,
    });

    if (!started.ok) {
      return { ok: false, result: text(started.error, true) };
    }

    while (Date.now() < options.deadline) {
      status = await runner.getRunnerStatus();

      if (status.connected) {
        break;
      }

      await sleep(Math.min(1000, Math.max(0, options.deadline - Date.now())));
    }

    logCostEvent({
      event: "codespace.wake",
      organizationId: options.organizationId,
      objectId: options.workspaceId,
      origin: "mcp",
      elapsedMs: Date.now() - startedAt,
      terminalReason: status.connected ? "connected" : `waiting_${started.status}${started.created ? "_created" : ""}`,
    });

    if (!status.connected) {
      const since = status.startRequestedAt === null ? null : Math.round((Date.now() - status.startRequestedAt) / 1000);
      const expect = started.created ? "A new Codespace takes about 1 to 3 minutes" : "A stopped Codespace takes about 10 to 30 seconds to resume";

      return {
        ok: false,
        result: text(
          [
            `[devspace] Waking this workspace's Codespace (${started.codespaceName}, ${started.status}${since === null ? "" : `, ${since}s so far`}). Nothing has run yet.`,
            `${expect}. Run the same command again to continue; it runs as soon as the Codespace is ready.`,
          ].join("\n"),
          true,
        ),
      };
    }
  }

  if (options.ownership.owner !== "codespace" || !status.ownedWorkspaces.some((entry) => entry.workspaceId === options.workspaceId && entry.status === "owned")) {
    const handoffStartedAt = Date.now();

    const handed = await runner.handoffIn({
      operationId: `op_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      userId: metadata.userId,
      repo: metadata.repo,
      organizationId: options.organizationId,
      workspaceId: options.workspaceId,
    });

    logCostEvent({
      event: "codespace.handoff_in",
      organizationId: options.organizationId,
      objectId: options.workspaceId,
      origin: "mcp",
      elapsedMs: Date.now() - handoffStartedAt,
      dirtyFiles: handed.ok ? handed.applied : undefined,
      terminalReason: handed.ok ? handed.mode : `http_${handed.status}`,
    });

    if (!handed.ok) {
      return { ok: false, result: text(`Could not hand the workspace to its Codespace: ${handed.error}`, true) };
    }
  }

  return { ok: true, runner };
}

/** Runs the call in the Codespace, after making sure the Codespace holds the workspace. */
export async function serveInCodespace(ctx: RoutingContext, call: CodespaceCall): Promise<ToolText> {
  const deadline = Date.now() + CALL_WAIT_MS;

  const woke = await wakeAndClaim({
    env: ctx.env,
    principal: ctx.principal,
    organizationId: ctx.principal.organizationId,
    workspaceId: ctx.workspaceId,
    metadata: ctx.metadata,
    ownership: ctx.ownership,
    deadline,
  });

  if (!woke.ok) {
    return woke.result;
  }

  const ref = { organizationId: ctx.principal.organizationId, workspaceId: ctx.workspaceId };

  switch (call.kind) {
    case "read":
    case "write":
    case "edit":
      return fileOpResult(call, await woke.runner.fileOp({ ...ref, operation: toOperation(call) }));
    case "bash": {
      const need = machineNeed(call.command);

      if (need.needed) {
        ctx.onSignal({ kind: "machine_needed", binary: need.binary });
      }

      return execInCodespace(woke.runner, ref, call.command, deadline);
    }
    case "show_changes":
      return showChangesInCodespace(ctx, woke.runner, ref, deadline);
  }
}

export type CodespaceCall =
  | { readonly kind: "read"; readonly path: string; readonly offset?: number; readonly limit?: number }
  | { readonly kind: "write"; readonly path: string; readonly content: string }
  | { readonly kind: "edit"; readonly path: string; readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }> }
  | { readonly kind: "bash"; readonly command: string }
  | { readonly kind: "show_changes" };

function toOperation(call: Extract<CodespaceCall, { kind: "read" | "write" | "edit" }>): FileOperation {
  switch (call.kind) {
    case "read":
      return { op: "read", path: call.path };
    case "write":
      return { op: "write", path: call.path, content: call.content };
    case "edit":
      return { op: "edit", path: call.path, edits: call.edits.map((edit) => ({ oldText: edit.oldText, newText: edit.newText })) };
  }
}

function fileOpResult(call: Extract<CodespaceCall, { kind: "read" | "write" | "edit" }>, result: Awaited<ReturnType<RepoRunnerDO["fileOp"]>>): ToolText {
  if (!result.ok) {
    return text(result.status === 404 && call.kind === "read" ? `File not found in workspace: "${call.path}"` : result.error, true);
  }

  const body = result.body;

  switch (body.kind) {
    case "read":
      return text(formatReadOutput(body.content, call.kind === "read" ? call.offset : undefined, call.kind === "read" ? call.limit : undefined));
    case "write":
      return text(`Wrote ${body.bytes} bytes to ${body.path}`);
    case "edit":
      return text(`Applied ${body.appliedCount} edit(s) to ${body.path}`);
    default:
      return text(`Unexpected reply from the Codespace (${body.kind}).`, true);
  }
}

/** The setup skill is virtual: served by DevSpace wherever the files are. */
export function virtualRead(path: string, offset?: number, limit?: number): ToolText | null {
  return path.replace(/^\.\//, "") === VIRTUAL_SETUP_SKILL_PATH ? text(formatReadOutput(DEVSPACE_SETUP_SKILL_CONTENT, offset, limit)) : null;
}

interface CollectedExec {
  readonly execId: string;
  readonly output: string;
  readonly result: Extract<ExecRpcResult, { ok: true }>;
}

/**
 * Polls a command the Codespace is running until it finishes or the deadline passes. Each poll
 * is a short RPC that returns at once; the waiting happens here, in the Worker.
 */
async function collectExec(runner: DurableObjectStub<RepoRunnerDO>, organizationId: string, first: Extract<ExecRpcResult, { ok: true }>, deadline: number): Promise<CollectedExec | { readonly error: string }> {
  let output = first.output;
  let latest = first;
  let attempt = 0;

  while (latest.status === "running" && Date.now() < deadline) {
    await sleep(Math.min(pollDelay(attempt), Math.max(0, deadline - Date.now())));
    attempt += 1;
    const next = await runner.pollExec({ organizationId, execId: first.execId, fromOffset: latest.nextOffset, waitMs: 0 });

    if (!next.ok) {
      return { error: next.error };
    }

    output += next.output;
    latest = next;
  }

  return { execId: first.execId, output, result: latest };
}

function formatExec(collected: CollectedExec, startedAt: number): ToolText {
  const { result, execId } = collected;
  const output = tail(collected.output).trimEnd();

  if (result.status === "running") {
    const seconds = Math.round((Date.now() - startedAt) / 1000);

    return text(
      [
        output,
        `[devspace] Still running in the Codespace after ${seconds}s (exec ${execId}). It keeps running (up to 10 minutes).`,
        `Resume with: devspace exec --resume ${execId}`,
      ]
        .filter((line) => line.length > 0)
        .join("\n"),
    );
  }

  const outcome = result.outcome;
  const exitCode = outcome?.exitCode ?? null;
  const ended =
    outcome === null
      ? ""
      : outcome.reason === "exited"
        ? exitCode === 0
          ? ""
          : `(exit code ${exitCode})`
        : outcome.reason === "timeout"
          ? "[devspace] The command was stopped at the 10-minute limit."
          : outcome.reason === "cancelled"
            ? "[devspace] The command was cancelled."
            : `[devspace] The command did not complete (${outcome.reason}${outcome.error ? `: ${outcome.error}` : ""}).`;

  const lines = [output, ended].filter((line) => line.length > 0);

  return { isError: !(outcome?.reason === "exited" && exitCode === 0), content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "(exit code 0)" }] };
}

async function execInCodespace(runner: DurableObjectStub<RepoRunnerDO>, ref: { organizationId: string; workspaceId: string }, command: string, deadline: number): Promise<ToolText> {
  const startedAt = Date.now();
  const started = await runner.exec({ ...ref, command, waitMs: 0 });

  if (!started.ok) {
    return text(started.error, true);
  }

  const collected = await collectExec(runner, ref.organizationId, started, deadline);

  if ("error" in collected) {
    return text(`Lost track of the command (exec ${started.execId}): ${collected.error}\nResume with: devspace exec --resume ${started.execId}`, true);
  }

  logCostEvent({
    event: "codespace.exec",
    organizationId: ref.organizationId,
    objectId: ref.workspaceId,
    origin: "mcp",
    elapsedMs: Date.now() - startedAt,
    terminalReason: collected.result.status === "running" ? "still_running" : (collected.result.outcome?.reason ?? "unknown"),
  });

  return formatExec(collected, startedAt);
}

/** `devspace exec --resume <execId>`: the rest of a command that outlasted its tool call. */
export async function resumeExec(env: WorkerEnv, principal: AuthenticatedPrincipal, metadata: WorkspaceMetadata, execId: string): Promise<ToolText> {
  const runner = runnerStubFor(env, metadata.userId, metadata.repo);
  const startedAt = Date.now();
  const first = await runner.pollExec({ organizationId: principal.organizationId, execId, fromOffset: 0, waitMs: 0 });

  if (!first.ok) {
    return text(first.error, true);
  }

  const collected = await collectExec(runner, principal.organizationId, first, startedAt + CALL_WAIT_MS);

  if ("error" in collected) {
    return text(collected.error, true);
  }

  return formatExec(collected, startedAt);
}

/**
 * `show_changes` while the Codespace holds the files: the same base-to-now diff the edge would
 * show, computed in the worktree with a throwaway index so the agent's own index is untouched.
 */
async function showChangesInCodespace(ctx: RoutingContext, runner: DurableObjectStub<RepoRunnerDO>, ref: { organizationId: string; workspaceId: string }, deadline: number): Promise<ToolText> {
  const base = ctx.metadata.baseSha;

  if (!/^[0-9a-f]{40}$/.test(base)) {
    return text("The workspace has no base commit to diff against.", true);
  }

  const script = `idx="$(mktemp -u)"; trap 'rm -f "$idx"' EXIT; export GIT_INDEX_FILE="$idx"; git read-tree ${base} && git add -A . && git -c core.quotepath=off diff --cached --no-color --no-ext-diff ${base}`;
  const started = await runner.exec({ ...ref, command: script, waitMs: 0 });

  if (!started.ok) {
    return text(started.error, true);
  }

  const collected = await collectExec(runner, ref.organizationId, started, deadline);

  if ("error" in collected) {
    return text(collected.error, true);
  }

  if (collected.result.status === "running" || collected.result.outcome?.exitCode !== 0) {
    return formatExec(collected, Date.now());
  }

  const diff = collected.output;
  const stats = diffStats(diff);

  if (stats.files === 0) {
    return text("No changes in workspace.");
  }

  const reviewUrl = `${ctx.env.APP_URL.replace(/\/$/, "")}/workspaces/${ctx.workspaceId}`;

  return text(
    [
      `${stats.files} file(s) changed (+${stats.additions} -${stats.deletions}) on ${ctx.metadata.repo}`,
      `Review diff UI: ${reviewUrl} (shows the last state synced from the Codespace)`,
      "",
      tail(diff),
    ].join("\n"),
  );
}

export function diffStats(diff: string): { files: number; additions: number; deletions: number } {
  let files = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files += 1;
    } else if (line.startsWith("+") && !line.startsWith("+++ ")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      deletions += 1;
    }
  }

  return { files, additions, deletions };
}

/**
 * Brings a Codespace-held workspace back to the edge (for `devspace verify`): wakes it if it is
 * away, then syncs back. Returns null when the edge holds everything afterwards.
 */
export async function syncBackToEdge(options: WakeOptions): Promise<string | null> {
  if (options.ownership.owner === "edge") {
    return null;
  }

  const woke = await wakeAndClaim(options);

  if (!woke.ok) {
    return woke.result.content.map((part) => part.text).join("\n");
  }

  const synced = await woke.runner.handoffOut({ organizationId: options.organizationId, workspaceId: options.workspaceId });

  if (!synced.ok) {
    return `Could not sync the workspace back from its Codespace: ${synced.error}`;
  }

  if (synced.ownership !== "edge") {
    const skipped = synced.skipped.slice(0, 5).map((entry) => `${entry.path} (${entry.reason})`).join(", ");

    return `The Codespace could not sync every change back (${skipped}${synced.skipped.length > 5 ? ", ..." : ""}), so verifying the edge copy would test stale code.`;
  }

  return null;
}
