import { DurableObject } from "cloudflare:workers";
import {
  encodeRunnerFrame,
  MAX_EXEC_TIMEOUT_MS,
  MAX_HANDOFF_BYTES,
  MAX_HANDOFF_FILES,
  parseRunnerFrame,
  PING_MESSAGE,
  PONG_MESSAGE,
  type RunnerErrorBody,
  type RunnerResultBody,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
  type WorktreeSummary,
} from "@devspace/core";
import { account, createDb, repoRunner } from "@devspace/db";
import type { Codespace, CodespacesClient, CreateRepoCodespaceInput } from "@devspace/github";
import { and, eq } from "drizzle-orm";
import { codespacesPort, runGitHub } from "./codespaces-port.ts";
import type { WorkerEnv } from "./env.ts";
import {
  BOOTSTRAP_REQUIRED_STATUS,
  DEVSPACE_CODESPACE_DISPLAY_NAME,
  RUNNER_CONNECT_HEADERS,
  type CancelExecRpcInput,
  type CancelExecRpcResult,
  type CodespaceLifecycle,
  type DestroyCodespaceRpcInput,
  type DestroyCodespaceRpcResult,
  type DropWorkspaceRpcResult,
  type EnsureStartedRpcInput,
  type EnsureStartedRpcResult,
  type ExecOutcome,
  type ExecRpcInput,
  type ExecRpcResult,
  type FileOpRpcInput,
  type FileOpRpcResult,
  type HandoffInRpcInput,
  type HandoffInRpcResult,
  type HandoffOutRpcInput,
  type HandoffOutRpcResult,
  type OwnedWorkspaceStatus,
  type PollExecRpcInput,
  type RebuildRpcInput,
  type RunnerIdentity,
  type RunnerStatus,
  type StopOutcome,
  type StopRpcInput,
  type StopRpcResult,
  type SyncBackOutcome,
  type WorkspaceRef,
} from "./repo-runner-rpc.ts";
import { logCostEvent, logMachineEvent } from "./telemetry.ts";
import { buildWorkspaceDoName, describeUnsynced, type HandoffSkippedFile, type RpcErrorResult, type RpcErrorStatus, type WorkspaceOwner } from "./workspace-rpc.ts";

// Budgets (docs/v2-plan.md, sections 5 and 6).
export const DEFAULT_IDLE_STOP_MS = 5 * 60 * 1000;
export const MAX_EXECS_PER_HOUR = 600;
export const MAX_EXEC_WAIT_MS = 20_000;

/** Mirrors the runner's worktree pool. */
export const MAX_OWNED_WORKSPACES = 10;
const DEFAULT_MACHINE = "basicLinux32gb";

/** GitHub's own idle timer only fires if DevSpace's stop failed. */
const GITHUB_BACKSTOP_IDLE_MINUTES = 15;
const DEFAULT_RETENTION_DAYS = 7;
const ACK_TIMEOUT_MS = 15_000;

/** How long a starting Codespace may take for its runner to connect before the alarm stops it. */
const BOOT_GRACE_MS = 10 * 60 * 1000;

/** How long a Codespace GitHub reports Available may go without a runner before it is stopped. */
export const RUNNER_STUCK_MS = 3 * 60 * 1000;
const FILE_OP_TIMEOUT_MS = 30_000;
const HANDOFF_TIMEOUT_MS = 120_000;

/** Output kept in memory per exec; anything older is replayed from the runner on demand. */
const MAX_BUFFERED_OUTPUT_BYTES = 1024 * 1024;
const MAX_BUFFERED_EXECS = 32;
const EXEC_ROW_RETENTION_MS = 60 * 60 * 1000;

/** Bound on prepare/claim attempts when edge edits race a handoff. */
const MAX_CLAIM_ATTEMPTS = 3;

/**
 * A stop GitHub did not confirm is tried again by the alarm, this many times in all, this far apart.
 * After that DevSpace stops trying and GitHub's own idle timer (GITHUB_BACKSTOP_IDLE_MINUTES) stops it.
 */
export const MAX_STOP_ATTEMPTS = 3;
export const STOP_RETRY_MS = 60_000;

/** What a caller is told while a stop, destroy or rebuild drains the Codespace: nothing was done. */
const DRAINING = (why: Draining) =>
  `The workspace's Codespace is ${why === "stop" ? "stopping" : why === "destroy" ? "being deleted" : "being rebuilt"}, so nothing was done. Run the same command again in a moment.`;

type Draining = "stop" | "destroy" | "rebuild";

interface HelloInfo {
  readonly runnerVersion: string;
  readonly worktrees: ReadonlyArray<WorktreeSummary>;
  readonly runningExecIds: ReadonlyArray<string>;
  readonly at: number;
}

interface RunnerState {
  readonly userId: string;
  readonly repo: string;
  readonly codespaceName: string | null;
  readonly lifecycle: CodespaceLifecycle;
  readonly idleMs: number;
  readonly lastActivityAt: number | null;
  readonly hello: HelloInfo | null;
  /**
   * Hours accounting: Codespace time DevSpace started, from its create or start request to the
   * stop or delete it confirmed. A stop DevSpace did not make (GitHub's backstop, a manual stop)
   * is found later and ends the interval when the runner was last connected.
   */
  readonly runningSince: number | null;
  /** When DevSpace last asked GitHub to create or start the Codespace. */
  readonly startRequestedAt?: number | null;
  /** When the runner's connection was last lost; null while connected. */
  readonly disconnectedAt?: number | null;
  /** When GitHub was first seen reporting the Codespace Available while no runner had connected. */
  readonly availableSeenAt?: number | null;
  readonly usageDay: string;
  readonly secondsUsedToday: number;
  readonly execWindowStart: number;
  readonly execsInWindow: number;
  /** Stops GitHub did not confirm since the last confirmed stop or start; >0 means DevSpace is stopping it. */
  readonly stopAttempts?: number;
}

interface SocketAttachment {
  readonly codespaceName: string;
  readonly connectedAt: number;
  /** Set once this socket's hello matched the authenticated Codespace; until then it is not the runner. */
  readonly verified: boolean;
}

type OwnedRow = {
  readonly workspace_id: string;
  readonly organization_id: string;
  readonly status: OwnedWorkspaceStatus;
  /** The claim this row is for; replies started for another claim are stale. */
  readonly claim_id: string | null;
}

type ExecRow = {
  readonly exec_id: string;
  readonly workspace_id: string;
  readonly organization_id: string;
  readonly command: string;
  readonly started_at: number;
  readonly finished_at: number | null;
  readonly outcome: string | null;
}

interface ExecBuffer {
  /** Combined-output byte offset of the first byte still held. */
  startOffset: number;
  endOffset: number;
  chunks: Array<{ readonly offset: number; readonly bytes: Uint8Array }>;
  outcome: ExecOutcome | null;
}

type RunnerReply = { readonly ok: true; readonly body: RunnerResultBody } | { readonly ok: false; readonly error: RunnerErrorBody | { readonly code: "unreachable" | "timeout"; readonly message: string } };

type ServerRequest = Extract<ServerToRunnerFrame, { readonly id: string }>;

type SyncBackResult = { outcome: SyncBackOutcome; applied: number; skipped: ReadonlyArray<HandoffSkippedFile> };

/** A reply that crossed a drop, a re-created workspace or a new claim: nothing was applied. */
const SUPERSEDED: SyncBackResult = { outcome: "superseded", applied: 0, skipped: [] };

/** Why a sync-back left the workspace off the edge, in a line a person can read. */
function reasonOf(result: SyncBackResult): string | undefined {
  if (result.outcome !== "needs_wake") {
    return undefined;
  }

  return result.skipped.length > 0 ? `Not synced back: ${describeUnsynced(result.skipped)}.` : "The sync-back did not complete.";
}

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function fail(status: RpcErrorStatus, error: string): RpcErrorResult {
  return { ok: false, status, error };
}

function runnerErrorStatus(code: string): RpcErrorStatus {
  switch (code) {
    case "not_found":
    case "unknown_workspace":
      return 404;
    case "path_outside_worktree":
    case "invalid_frame":
      return 400;
    case "too_large":
      return 413;
    case "edit_conflict":
    case "workspace_busy":
    case "pool_full":
    case "unsynced_changes":
    case "unreachable":
      return 409;
    default:
      return 500;
  }
}


function readOutcome(stored: string | null): ExecOutcome | null {
  // SAFETY: runner_execs.outcome is written only by this object, from an ExecOutcome.
  return stored === null ? null : (JSON.parse(stored) as ExecOutcome);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Owns at most one pooled GitHub Codespace for one (user, repository) and the
 * `devspace-runner` connection inside it.
 *
 * Cost shape:
 * - The runner's WebSocket is accepted with the Hibernation API and heartbeats are
 *   answered by the runtime's auto-response, so an idle connected Codespace costs
 *   no Durable Object duration.
 * - It never polls GitHub: readiness is "the runner said hello", which callers read
 *   through `getRunnerStatus`. Each RPC makes at most 3 GitHub calls.
 * - One idle alarm, armed only by real activity and only when
 *   `AUTONOMOUS_JOBS_ENABLED === "true"`. When it fires it syncs every owned
 *   workspace back, stops the Codespace and never reschedules.
 * - Calls go one way: this object calls WorkspaceDO, never the reverse.
 */
export class RepoRunnerDO extends DurableObject<WorkerEnv> {
  private starting: Promise<EnsureStartedRpcResult> | null = null;
  /** Serializes everything that creates, starts, stops or deletes the Codespace. */
  private lifecycleTail: Promise<void> = Promise.resolve();
  /** Workspaces with a handoff in flight in this instance; their rows are not repaired underneath them. */
  private readonly inFlight = new Set<string>();
  private readonly pending = new Map<string, { resolve: (reply: RunnerReply) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly buffers = new Map<string, ExecBuffer>();
  private readonly execWaiters = new Map<string, Set<() => void>>();
  /**
   * Set while a stop, destroy or rebuild moves every workspace out of the Codespace: no claim and
   * no write is accepted until it finishes, so nothing it has already synced back can change
   * behind it. In memory on purpose: the drain lives and dies with this instance's own task.
   */
  private draining: Draining | null = null;
  /** Claims and writes in progress; a drain waits for them before it syncs anything back. */
  private readonly inFlightOps = new Set<Promise<unknown>>();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_MESSAGE, PONG_MESSAGE));
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS runner_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runner_workspaces (
        workspace_id TEXT PRIMARY KEY NOT NULL,
        organization_id TEXT NOT NULL,
        status TEXT NOT NULL,
        claim_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runner_worktree_orgs (
        workspace_id TEXT PRIMARY KEY NOT NULL,
        organization_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runner_discards (
        workspace_id TEXT PRIMARY KEY NOT NULL,
        done INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runner_execs (
        exec_id TEXT PRIMARY KEY NOT NULL,
        workspace_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        command TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        outcome TEXT
      );
    `);

    // Tables created before claim_id existed: CREATE TABLE IF NOT EXISTS leaves them as they were.
    const columns = ctx.storage.sql.exec<{ readonly name: string }>("PRAGMA table_info(runner_workspaces)").toArray();

    if (!columns.some((column) => column.name === "claim_id")) {
      ctx.storage.sql.exec("ALTER TABLE runner_workspaces ADD COLUMN claim_id TEXT");
    }
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private loadState(): RunnerState | null {
    const row = this.ctx.storage.sql
      .exec<{ readonly value: string }>("SELECT value FROM runner_meta WHERE key = 'state'")
      .toArray()[0];

    // SAFETY: runner_meta.state is written exclusively by saveState.
    return row ? (JSON.parse(row.value) as RunnerState) : null;
  }

  private saveState(state: RunnerState): RunnerState {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO runner_meta (key, value) VALUES ('state', ?)", JSON.stringify(state));

    return state;
  }

  private updateState(patch: Partial<RunnerState>): RunnerState | null {
    const state = this.loadState();

    return state ? this.saveState({ ...state, ...patch }) : null;
  }

  /** The first caller names the (user, repo); every later caller must agree. */
  private requireIdentity(identity: RunnerIdentity): RunnerState | RpcErrorResult {
    const state = this.loadState();

    if (!state) {
      const nowMs = Date.now();

      return this.saveState({
        userId: identity.userId,
        repo: identity.repo,
        codespaceName: null,
        lifecycle: "none",
        idleMs: DEFAULT_IDLE_STOP_MS,
        lastActivityAt: null,
        hello: null,
        runningSince: null,
        usageDay: utcDay(nowMs),
        secondsUsedToday: 0,
        execWindowStart: nowMs,
        execsInWindow: 0,
      });
    }

    if (state.userId !== identity.userId || state.repo.toLowerCase() !== identity.repo.toLowerCase()) {
      return fail(403, "This runner belongs to a different user or repository.");
    }

    return state;
  }

  /** For destructive calls: never creates state, and refuses any identity but the recorded one. */
  private checkIdentity(identity: RunnerIdentity): RunnerState | RpcErrorResult {
    const state = this.loadState();

    if (!state) {
      return fail(404, "This user has no Codespace for this repository.");
    }

    if (state.userId !== identity.userId || state.repo.toLowerCase() !== identity.repo.toLowerCase()) {
      return fail(403, "This runner belongs to a different user or repository.");
    }

    return state;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(task);
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  /**
   * Runs a claim or a write unless a drain has begun, and lets a drain that begins meanwhile wait
   * for it. Bounded: every such call ends within its own runner timeout.
   */
  private async admit<T>(task: () => Promise<T>): Promise<T | RpcErrorResult> {
    if (this.draining) {
      return fail(409, DRAINING(this.draining));
    }

    const run = task();
    this.inFlightOps.add(run);

    try {
      return await run;
    } finally {
      this.inFlightOps.delete(run);
    }
  }

  /** Drains the Codespace for `why`: refuses new claims and writes, waits for those in progress, then runs `task`. */
  private async drain<T>(why: Draining, task: () => Promise<T>): Promise<T> {
    this.draining = why;

    try {
      await Promise.allSettled([...this.inFlightOps]);

      return await task();
    } finally {
      this.draining = null;
    }
  }

  /** A Codespace belongs to one GitHub user: nobody else's call may use it, read from it or keep it awake. */
  private refuseForeignCaller(userId: string): RpcErrorResult | null {
    const state = this.loadState();

    return state && state.userId !== userId
      ? fail(403, "This workspace's files are in its creator's GitHub Codespace, which only they can use. Ask them to continue, or open your own workspace.")
      : null;
  }

  private ownedRows(): OwnedRow[] {
    return this.ctx.storage.sql
      .exec<OwnedRow>("SELECT workspace_id, organization_id, status, claim_id FROM runner_workspaces ORDER BY workspace_id")
      .toArray();
  }

  private ownedRow(workspaceId: string): OwnedRow | null {
    return (
      this.ctx.storage.sql
        .exec<OwnedRow>("SELECT workspace_id, organization_id, status, claim_id FROM runner_workspaces WHERE workspace_id = ?", workspaceId)
        .toArray()[0] ?? null
    );
  }

  /** Sets the row's status; a claim id given replaces the row's, none keeps it. */
  private setOwnedRow(ref: WorkspaceRef, status: OwnedWorkspaceStatus, claimId: string | null = null): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO runner_workspaces (workspace_id, organization_id, status, claim_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         organization_id = excluded.organization_id,
         status = excluded.status,
         claim_id = COALESCE(excluded.claim_id, runner_workspaces.claim_id),
         updated_at = excluded.updated_at`,
      ref.workspaceId,
      ref.organizationId,
      status,
      claimId,
      Date.now(),
    );
  }

  /** True while `row`'s claim is still the one this object holds for the workspace. */
  private isCurrentClaim(row: OwnedRow): boolean {
    return this.ownedRow(row.workspace_id)?.claim_id === row.claim_id;
  }

  private deleteOwnedRow(workspaceId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM runner_workspaces WHERE workspace_id = ?", workspaceId);
  }

  private isDiscarded(workspaceId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM runner_discards WHERE workspace_id = ?", workspaceId).toArray().length > 0;
  }

  /**
   * WorkspaceDO's marker is the truth; these rows are a cache of it. Re-read the marker and
   * make the row agree: owned while the Codespace holds the workspace, absent otherwise.
   * Returns the marker, or "gone" when the workspace no longer exists or is not this runner's.
   */
  private async reconcile(ref: WorkspaceRef, fromOwnFlight = false): Promise<WorkspaceOwner | "gone"> {
    const state = this.loadState();

    if (!state) {
      return "gone";
    }

    const read = await this.workspaceStub(ref)
      .getHandoffOwnership({ organizationId: ref.organizationId, userId: state.userId, repo: state.repo })
      .catch(() => null);

    // Unknown, or not this caller's to know (403): leave the cache alone rather than guess.
    if (read === null || (!read.ok && read.status !== 404)) {
      return read !== null && !read.ok && read.status === 403 ? "gone" : this.ownedRow(ref.workspaceId) ? "codespace" : "edge";
    }

    const owner = read.ok ? read.ownership.owner : "gone";

    if (this.inFlight.has(ref.workspaceId) && !fromOwnFlight) {
      return owner;
    }

    if (owner === "gone") {
      await this.forgetGoneWorkspace(ref.workspaceId);
    } else if (owner === "edge" || this.isDiscarded(ref.workspaceId)) {
      this.deleteOwnedRow(ref.workspaceId);
    } else {
      this.setOwnedRow(ref, "owned", read.ok ? (read.ownership.claimId ?? null) : null);
    }

    return owner;
  }

  private async reconcileAll(): Promise<void> {
    for (const row of this.ownedRows()) {
      await this.reconcile({ organizationId: row.organization_id, workspaceId: row.workspace_id });
    }
  }

  /**
   * The workspace no longer exists (it expired or was deleted without this object hearing): its
   * worktree holds nothing anyone can claim, and the runner never prunes a worktree that was not
   * released, so it is discarded like a dropped workspace, now or when the runner is back.
   */
  private async forgetGoneWorkspace(workspaceId: string): Promise<void> {
    const hadWorktree =
      this.ownedRow(workspaceId) !== null ||
      this.ctx.storage.sql.exec("SELECT 1 FROM runner_worktree_orgs WHERE workspace_id = ?", workspaceId).toArray().length > 0 ||
      (this.loadState()?.hello?.worktrees ?? []).some((entry) => entry.workspaceId === workspaceId);

    this.deleteOwnedRow(workspaceId);

    if (!hadWorktree) {
      return;
    }

    this.ctx.storage.sql.exec("DELETE FROM runner_worktree_orgs WHERE workspace_id = ?", workspaceId);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO runner_discards (workspace_id, done) VALUES (?, 0)", workspaceId);

    if (this.runnerSocket()) {
      await this.discardWorktree(workspaceId);
    }
  }

  private async afterHello(runningExecIds: ReadonlyArray<string>): Promise<void> {
    await this.sendPendingDiscards();
    await this.reconcileExecs(runningExecIds);
  }

  /**
   * A hello states what the runner is running. A command this object still counts as running
   * but the runner does not is asked for by resume only: its result if the runner finished it
   * while away, or `not_found` if the runner restarted, which closes it as lost. Never re-run.
   */
  private async reconcileExecs(runningExecIds: ReadonlyArray<string>): Promise<void> {
    const running = new Set(runningExecIds);

    const unfinished = this.ctx.storage.sql
      .exec<{ readonly exec_id: string; readonly workspace_id: string; readonly command: string }>(
        "SELECT exec_id, workspace_id, command FROM runner_execs WHERE finished_at IS NULL",
      )
      .toArray();

    for (const row of unfinished) {
      if (running.has(row.exec_id)) {
        continue;
      }

      const reply = await this.request(
        // Past any output: only the result, if the runner has one, comes back.
        { type: "exec_request", id: crypto.randomUUID(), execId: row.exec_id, workspaceId: row.workspace_id, command: row.command, fromOffset: Number.MAX_SAFE_INTEGER, resumeOnly: true },
        ACK_TIMEOUT_MS,
      );

      if (!reply.ok && (reply.error.code === "not_found" || reply.error.code === "unknown_workspace")) {
        const outcome: ExecOutcome = { reason: "lost", exitCode: null, signal: null, durationMs: 0, error: "The Codespace's connection to DevSpace restarted and this command's result was lost. Nothing was run twice; run it again if you still need it." };
        this.ctx.storage.sql.exec("UPDATE runner_execs SET finished_at = ?, outcome = ? WHERE exec_id = ? AND finished_at IS NULL", Date.now(), JSON.stringify(outcome), row.exec_id);
        const buffer = this.buffers.get(row.exec_id);

        if (buffer && !buffer.outcome) {
          buffer.outcome = outcome;
          this.wakeExecWaiters(row.exec_id);
        }
      }
    }
  }

  /** Discards the runner could not take yet (it was away) go out as soon as it is back. */
  private async sendPendingDiscards(): Promise<void> {
    const pending = this.ctx.storage.sql
      .exec<{ readonly workspace_id: string }>("SELECT workspace_id FROM runner_discards WHERE done = 0")
      .toArray();

    for (const { workspace_id: workspaceId } of pending) {
      await this.discardWorktree(workspaceId);
    }
  }

  private async discardWorktree(workspaceId: string): Promise<boolean | null> {
    const reply = await this.request({ type: "discard_worktree", id: crypto.randomUUID(), workspaceId }, HANDOFF_TIMEOUT_MS);

    if (!reply.ok || reply.body.kind !== "discard_worktree") {
      return null;
    }

    this.ctx.storage.sql.exec("UPDATE runner_discards SET done = 1 WHERE workspace_id = ?", workspaceId);
    const state = this.loadState();

    if (state?.hello) {
      const worktrees = state.hello.worktrees.filter((entry) => entry.workspaceId !== workspaceId);
      this.saveState({ ...state, hello: { ...state.hello, worktrees } });
    }

    return reply.body.removed;
  }

  /**
   * The workspace is being deleted (its Codespace-only changes discarded): forget it here and
   * have the runner remove its worktree, now or as soon as it reconnects. Afterwards nothing
   * for this workspace is accepted. The Worker then calls WorkspaceDO.destroy with discard.
   */
  public async dropWorkspace(ref: WorkspaceRef): Promise<DropWorkspaceRpcResult> {
    const row = this.ownedRow(ref.workspaceId);

    if (row && row.organization_id !== ref.organizationId) {
      return fail(403, "Forbidden: workspace belongs to a different organization.");
    }

    // Which organization's workspace a worktree holds is recorded at every claim and outlives
    // the row cache, so a missing row never lets another organization drop it.
    const recordedOrg = this.ctx.storage.sql
      .exec<{ readonly organization_id: string }>("SELECT organization_id FROM runner_worktree_orgs WHERE workspace_id = ?", ref.workspaceId)
      .toArray()[0]?.organization_id;

    if (recordedOrg !== undefined && recordedOrg !== ref.organizationId) {
      return fail(403, "Forbidden: workspace belongs to a different organization.");
    }

    // With no record at all, WorkspaceDO decides. A workspace that no longer exists (404) may be
    // dropped; one that belongs elsewhere (403) may not.
    if (!row && recordedOrg === undefined) {
      const state = this.loadState();

      const truth = state
        ? await this.workspaceStub(ref).getHandoffOwnership({ organizationId: ref.organizationId, userId: state.userId, repo: state.repo })
        : fail(404, "No runner state.");

      if (!truth.ok && truth.status !== 404) {
        return fail(truth.status, truth.error);
      }
    }

    this.deleteOwnedRow(ref.workspaceId);
    this.ctx.storage.sql.exec("DELETE FROM runner_worktree_orgs WHERE workspace_id = ?", ref.workspaceId);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO runner_discards (workspace_id, done) VALUES (?, 0)", ref.workspaceId);

    const execIds = this.ctx.storage.sql
      .exec<{ readonly exec_id: string }>("SELECT exec_id FROM runner_execs WHERE workspace_id = ? AND organization_id = ?", ref.workspaceId, ref.organizationId)
      .toArray();

    for (const { exec_id: execId } of execIds) {
      this.buffers.delete(execId);
    }

    this.ctx.storage.sql.exec("DELETE FROM runner_execs WHERE workspace_id = ? AND organization_id = ?", ref.workspaceId, ref.organizationId);
    const removed = this.runnerSocket() ? await this.discardWorktree(ref.workspaceId) : null;

    return { ok: true, worktreeRemoved: removed };
  }

  /**
   * Only `owned` workspaces accept runner calls: `claiming` and `releasing` mean the edge may
   * hold the files. A row that disagrees with WorkspaceDO's marker is repaired first.
   */
  private async requireOwned(ref: WorkspaceRef): Promise<OwnedRow | RpcErrorResult> {
    const cached = this.ownedRow(ref.workspaceId);

    if (cached && cached.organization_id !== ref.organizationId) {
      return fail(403, "Forbidden: workspace belongs to a different organization.");
    }

    if (!cached || cached.status !== "owned") {
      await this.reconcile(ref);
    }

    const row = this.ownedRow(ref.workspaceId);

    if (!row) {
      return fail(409, "This workspace is not held by the Codespace; hand it in first.");
    }

    if (row.organization_id !== ref.organizationId) {
      return fail(403, "Forbidden: workspace belongs to a different organization.");
    }

    if (row.status !== "owned") {
      return fail(409, `Workspace is ${row.status === "claiming" ? "being handed in" : "being synced back"}; retry shortly.`);
    }

    return row;
  }

  private workspaceStub(ref: { readonly organizationId: string; readonly workspaceId: string }) {
    return this.env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ref.organizationId, ref.workspaceId));
  }

  private isCodespacesEnabled(): boolean {
    return this.env.CODESPACES_ENABLED === "true" && this.env.DEVSPACE_KILL_SWITCH !== "true";
  }

  /** Real work happened: push the idle deadline. One state write and at most one alarm write. */
  private async touchActivity(): Promise<void> {
    const nowMs = Date.now();
    const state = this.updateState({ lastActivityAt: nowMs });

    if (!state || !state.codespaceName || this.env.AUTONOMOUS_JOBS_ENABLED !== "true") {
      return;
    }

    await this.ctx.storage.setAlarm(nowMs + state.idleMs);
  }

  /** A connected Codespace always has an idle deadline: arm one if none is armed, without counting as activity. */
  private async ensureIdleAlarm(): Promise<void> {
    const state = this.loadState();

    if (!state?.codespaceName || this.env.AUTONOMOUS_JOBS_ENABLED !== "true" || (await this.ctx.storage.getAlarm()) !== null) {
      return;
    }

    await this.ctx.storage.setAlarm(Math.max(Date.now(), (state.lastActivityAt ?? Date.now()) + state.idleMs));
  }

  /** Close the running-time interval into today's counter, ending it at `endMs` (default now). */
  private accrueUsage(state: RunnerState, nowMs: number, endMs: number = nowMs): Partial<RunnerState> {
    const day = utcDay(nowMs);
    const base = state.usageDay === day ? state.secondsUsedToday : 0;

    if (state.runningSince === null) {
      return { usageDay: day, secondsUsedToday: base };
    }

    // Only the part of the interval that falls on today counts toward today's cap.
    const dayStart = Date.parse(`${day}T00:00:00.000Z`);
    const from = Math.max(state.runningSince, dayStart);

    return { usageDay: day, secondsUsedToday: base + Math.max(0, Math.round((Math.min(endMs, nowMs) - from) / 1000)), runningSince: null };
  }

  /** Today's Codespace seconds, including the interval still open. */
  private usedSecondsToday(state: RunnerState, nowMs: number): number {
    const accrued = this.accrueUsage(state, nowMs);

    return accrued.secondsUsedToday ?? 0;
  }

  /** The daily hours cap from the repository settings: refuses a wake once today's time is used up. */
  private dailyCapRefusal(state: RunnerState, capHours: number | undefined, nowMs: number): RpcErrorResult | null {
    if (capHours === undefined || capHours <= 0) {
      return null;
    }

    const used = this.usedSecondsToday(state, nowMs);

    if (used < capHours * 3600) {
      return null;
    }

    const resetAt = Date.parse(`${utcDay(nowMs)}T00:00:00.000Z`) + 24 * 60 * 60 * 1000;
    const minutes = Math.max(1, Math.ceil((resetAt - nowMs) / 60_000));

    return fail(
      429,
      `Today's Codespace time for ${state.repo} is used up (${(used / 3600).toFixed(1)}h of the ${capHours}h daily cap set in DevSpace's repository settings). ` +
        `It resets at 00:00 UTC (${new Date(resetAt).toISOString()}, in ${Math.floor(minutes / 60)}h ${minutes % 60}m). Until then commands that need a machine cannot run; raise the cap in the dashboard to continue now.`,
    );
  }

  /** DevSpace asked GitHub for a running Codespace: the machine is on from here. */
  private noteMachineOn(reason: "created" | "started" | "adopted"): void {
    const state = this.loadState();

    if (!state) {
      return;
    }

    const nowMs = Date.now();
    // A retry while it is still coming up keeps the original request time.
    const startRequestedAt = state.runningSince === null ? nowMs : (state.startRequestedAt ?? nowMs);
    this.saveState({ ...state, runningSince: state.runningSince ?? nowMs, startRequestedAt });

    if (state.runningSince === null) {
      logMachineEvent({ event: "machine.on", runner: this.ctx.id.toString(), reason });
    }
  }

  /**
   * GitHub reports the Codespace stopped although DevSpace did not stop it: close the interval
   * at the runner's last disconnect, and leave every workspace it held `needs_wake`, because
   * nothing synced them back.
   */
  private async noteObservedStop(): Promise<void> {
    const state = this.loadState();

    if (!state || (state.runningSince === null && state.lifecycle === "stopped")) {
      return;
    }

    const nowMs = Date.now();
    const endMs = state.disconnectedAt ?? nowMs;

    for (const row of this.ownedRows()) {
      await this.workspaceStub({ organizationId: row.organization_id, workspaceId: row.workspace_id })
        .markNeedsWake({ organizationId: row.organization_id, userId: state.userId, repo: state.repo, reason: "The Codespace stopped before syncing back." })
        .catch(() => undefined);
    }

    const wasOn = state.runningSince !== null;
    this.saveState({ ...state, ...this.accrueUsage(state, nowMs, endMs), lifecycle: "stopped", hello: null });
    // Nothing left to stop.
    await this.ctx.storage.deleteAlarm();

    if (wasOn) {
      logMachineEvent({ event: "machine.off", runner: this.ctx.id.toString(), reason: "observed_stopped", at: new Date(endMs).toISOString() });
    }
  }

  /**
   * Mirrors this object's lifecycle into D1's `repo_runner` rows (one per organization the
   * Worker registered for this user and repository), so list views never wake this object.
   * Best-effort: a failed write is logged and repaired by the next lifecycle change.
   */
  private async mirror(): Promise<void> {
    const state = this.loadState();

    if (!state) {
      return;
    }

    const nowMs = Date.now();
    const mirrored = state.codespaceName === null ? "not_created" : state.lifecycle === "none" ? "not_created" : state.lifecycle;

    try {
      await createDb(this.env.DB)
        .update(repoRunner)
        .set({
          codespaceName: state.codespaceName,
          state: mirrored,
          githubUrl: state.codespaceName === null ? null : `https://github.com/codespaces/${state.codespaceName}`,
          lastActiveAt: state.lastActivityAt === null ? null : new Date(state.lastActivityAt),
          secondsUsedToday: this.usedSecondsToday(state, nowMs),
          updatedAt: new Date(nowMs),
        })
        .where(and(eq(repoRunner.userId, state.userId), eq(repoRunner.repoFullName, state.repo.toLowerCase())));
    } catch (err) {
      logCostEvent({ event: "runner.mirror_failed", objectId: this.ctx.id.toString(), origin: "rpc", error: err instanceof Error ? err.message : String(err) });
    }
  }

  // -------------------------------------------------------------------------
  // Runner connection (WebSocket Hibernation)
  // -------------------------------------------------------------------------

  private attachmentOf(socket: WebSocket): SocketAttachment | null {
    // SAFETY: every accepted socket is given a SocketAttachment in fetch() before anything else.
    return socket.deserializeAttachment() as SocketAttachment | null;
  }

  /** The runner: the open socket that proved itself with a valid hello. */
  private runnerSocket(): WebSocket | null {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN && this.attachmentOf(socket)?.verified === true) {
        return socket;
      }
    }

    return null;
  }

  private isConnected(state: RunnerState | null): boolean {
    return state?.hello != null && this.runnerSocket() !== null;
  }

  /** Only the Worker's `/api/runner/ws` route reaches this, after authenticating the runner. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade.", { status: 426 });
    }

    const userId = request.headers.get(RUNNER_CONNECT_HEADERS.userId) ?? "";
    const repo = request.headers.get(RUNNER_CONNECT_HEADERS.repo) ?? "";
    const codespaceName = request.headers.get(RUNNER_CONNECT_HEADERS.codespaceName) ?? "";

    if (!userId || !repo || !codespaceName) {
      return new Response("Missing runner identity.", { status: 400 });
    }

    const identity = this.checkIdentity({ userId, repo });

    if ("ok" in identity) {
      return new Response(identity.error, { status: identity.status });
    }

    const refusal = this.refuseRunner(identity, codespaceName);

    if (refusal) {
      return new Response(refusal, { status: 409 });
    }

    // The live runner stays until the newcomer proves itself with a valid hello; at most one
    // unproven newcomer waits beside it.
    for (const socket of this.ctx.getWebSockets()) {
      if (this.attachmentOf(socket)?.verified !== true) {
        socket.close(4001, "replaced by a newer connection");
      }
    }

    const pair = new WebSocketPair();
    // SAFETY: a WebSocketPair always holds exactly the two ends, client first.
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    const attachment: SocketAttachment = { codespaceName, connectedAt: Date.now(), verified: false };
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    logCostEvent({ event: "runner.connected", objectId: this.ctx.id.toString(), origin: "request" });

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Only the Codespace this object created or adopted, by name, while DevSpace means it to be up:
   * never an arbitrary first caller, and never a runner reconnecting to a Codespace DevSpace is
   * stopping, deleting or has stopped (its supervisor or GitHub's shutdown grace could bring one back).
   */
  private refuseRunner(state: RunnerState, codespaceName: string): string | null {
    if (state.codespaceName === null || state.codespaceName !== codespaceName) {
      return "This Codespace is not the one DevSpace runs for this repository.";
    }

    if (this.draining || (state.stopAttempts ?? 0) > 0 || (state.lifecycle !== "starting" && state.lifecycle !== "running")) {
      return "DevSpace is stopping or has stopped this Codespace.";
    }

    return null;
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Binary messages are not frames.
    if (message instanceof ArrayBuffer) {
      return;
    }

    if (message === PING_MESSAGE) {
      // Normally answered by the auto-response; kept for completeness.
      socket.send(PONG_MESSAGE);

      return;
    }

    const parsed = parseRunnerFrame(message);
    const verified = this.attachmentOf(socket)?.verified === true;

    if (!parsed.ok) {
      logCostEvent({ event: "runner.invalid_frame", objectId: this.ctx.id.toString(), origin: "request", error: parsed.error });

      // A reply we cannot accept still ends the wait for it.
      if (verified && parsed.requestId !== undefined) {
        this.settle(parsed.requestId, { ok: false, error: { code: "invalid_frame", message: parsed.error } });
      }

      return;
    }

    // Until its hello is accepted, a socket can say nothing else.
    if (!verified && parsed.frame.type !== "hello") {
      return;
    }

    await this.handleFrame(socket, parsed.frame);
  }

  private async handleFrame(socket: WebSocket, frame: RunnerToServerFrame): Promise<void> {
    switch (frame.type) {
      case "hello": {
        const attachment = this.attachmentOf(socket);
        const state = this.loadState();

        if (
          !state ||
          !attachment ||
          frame.codespaceName !== attachment.codespaceName ||
          frame.repository.toLowerCase() !== state.repo.toLowerCase() ||
          // The state may have moved on since the upgrade was accepted (a stop began).
          this.refuseRunner(state, attachment.codespaceName) !== null
        ) {
          // Only the newcomer goes; a healthy runner is untouched.
          socket.close(4003, "hello does not match the authenticated Codespace");

          return;
        }

        // Proven: it replaces any previous runner connection.
        socket.serializeAttachment({ ...attachment, verified: true });

        for (const other of this.ctx.getWebSockets()) {
          if (other !== socket) {
            other.close(4001, "replaced by a newer runner connection");
          }
        }

        this.failPending("the Codespace's connection to DevSpace restarted");
        const nowMs = Date.now();
        const wasStarting = state.lifecycle === "starting";

        if (state.runningSince === null) {
          // Started outside DevSpace's own request (adopted): on from the moment we know.
          logMachineEvent({ event: "machine.on", runner: this.ctx.id.toString(), reason: "adopted" });
        }

        this.saveState({
          ...state,
          codespaceName: attachment.codespaceName,
          lifecycle: "running",
          runningSince: state.runningSince ?? nowMs,
          disconnectedAt: null,
          availableSeenAt: null,
          hello: { runnerVersion: frame.runnerVersion, worktrees: frame.worktrees, runningExecIds: frame.runningExecIds, at: nowMs },
        });
        logMachineEvent({
          event: "machine.runner_connected",
          runner: this.ctx.id.toString(),
          elapsedMs: wasStarting && state.startRequestedAt ? nowMs - state.startRequestedAt : null,
        });
        await this.mirror();

        // A Codespace DevSpace started coming up is activity; a reconnect of a running one is not,
        // but it still leaves an idle deadline armed.
        if (wasStarting) {
          await this.touchActivity();
        } else {
          await this.ensureIdleAlarm();
        }

        void this.afterHello(frame.runningExecIds);

        return;
      }

      case "result": {
        this.settle(frame.id, frame.ok ? { ok: true, body: frame.body } : { ok: false, error: frame.error });

        return;
      }

      case "exec_output": {
        this.appendOutput(frame.execId, frame.offset, frame.data);

        return;
      }

      case "exec_result": {
        const base = { reason: frame.reason, exitCode: frame.exitCode, signal: frame.signal, durationMs: frame.durationMs };
        const outcome: ExecOutcome = frame.error === undefined ? base : { ...base, error: frame.error };

        const finished = this.ctx.storage.sql.exec(
          "UPDATE runner_execs SET finished_at = ?, outcome = ? WHERE exec_id = ? AND finished_at IS NULL",
          Date.now(),
          JSON.stringify(outcome),
          frame.execId,
        );

        const buffer = this.buffers.get(frame.execId);

        if (buffer && !buffer.outcome) {
          buffer.outcome = outcome;
          this.wakeExecWaiters(frame.execId);
        }

        // Only the end of a command DevSpace started, seen the first time, is activity:
        // an unknown or replayed result never moves the idle deadline.
        if (finished.rowsWritten > 0) {
          await this.touchActivity();
        }

        return;
      }

      case "ping":
        socket.send(PONG_MESSAGE);

        return;
      case "pong":
        return;
    }
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    this.onSocketGone(socket, `closed ${code} ${reason}`);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.onSocketGone(socket, "socket error");
  }

  private onSocketGone(socket: WebSocket, detail: string): void {
    // An unproven newcomer, or a runner already replaced, leaving changes nothing.
    if (this.attachmentOf(socket)?.verified !== true || this.runnerSocket() !== null) {
      return;
    }

    this.failPending("the Codespace's connection to DevSpace dropped");
    const state = this.loadState();

    if (state) {
      // The runner going away does not stop the machine; its interval stays open until a stop is
      // confirmed or found (noteObservedStop ends it here).
      this.saveState({ ...state, disconnectedAt: Date.now(), hello: null });
    }

    logCostEvent({ event: "runner.disconnected", objectId: this.ctx.id.toString(), origin: "request", terminalReason: detail });
  }

  private failPending(why: string): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: { code: "unreachable", message: `No reply: ${why}.` } });
      this.pending.delete(id);
    }
  }

  private settle(id: string, reply: RunnerReply): void {
    const waiter = this.pending.get(id);

    if (waiter) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
    }
  }

  private request(frame: ServerRequest, timeoutMs: number): Promise<RunnerReply> {
    const socket = this.runnerSocket();

    if (!socket) {
      return Promise.resolve({ ok: false, error: { code: "unreachable", message: "DevSpace is not connected to the Codespace." } });
    }

    return new Promise<RunnerReply>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(frame.id);
        resolve({ ok: false, error: { code: "timeout", message: `The Codespace did not answer within ${timeoutMs} ms.` } });
      }, timeoutMs);

      this.pending.set(frame.id, { resolve, timer });
      socket.send(encodeRunnerFrame(frame));
    });
  }

  private sendFrame(frame: ServerToRunnerFrame): boolean {
    const socket = this.runnerSocket();

    if (!socket) {
      return false;
    }

    socket.send(encodeRunnerFrame(frame));

    return true;
  }

  // -------------------------------------------------------------------------
  // Codespace lifecycle
  // -------------------------------------------------------------------------

  public async getRunnerStatus(): Promise<RunnerStatus> {
    const state = this.loadState();
    const nowMs = Date.now();
    const windowFresh = state !== null && nowMs - state.execWindowStart < 60 * 60 * 1000;

    return {
      ok: true,
      codespaceName: state?.codespaceName ?? null,
      lifecycle: state?.lifecycle ?? "none",
      connected: this.isConnected(state),
      runnerVersion: state?.hello?.runnerVersion ?? null,
      worktrees: state?.hello?.worktrees ?? [],
      ownedWorkspaces: this.ownedRows().map((row) => ({ workspaceId: row.workspace_id, status: row.status })),
      lastActivityAt: state?.lastActivityAt ?? null,
      idleStopAt: await this.ctx.storage.getAlarm(),
      secondsUsedToday: state ? this.usedSecondsToday(state, nowMs) : 0,
      startRequestedAt: state?.startRequestedAt ?? null,
      execsThisHour: windowFresh ? state.execsInWindow : 0,
      bufferedOutputBytes: [...this.buffers.values()].reduce((sum, buffer) => sum + buffer.endOffset - buffer.startOffset, 0),
    };
  }

  /** Single flight: concurrent callers share one attempt, so at most one Codespace is ever created. */
  public async ensureStarted(input: EnsureStartedRpcInput): Promise<EnsureStartedRpcResult> {
    if (!this.isCodespacesEnabled()) {
      return fail(503, "Codespace mode is disabled.");
    }

    if (this.starting) {
      return this.starting;
    }

    const attempt = this.exclusive(() => this.ensureStartedOnce(input, null));
    this.starting = attempt;

    try {
      return await attempt;
    } finally {
      if (this.starting === attempt) {
        this.starting = null;
      }

      await this.mirror();
    }
  }

  private async ensureStartedOnce(input: EnsureStartedRpcInput, excludeName: string | null): Promise<EnsureStartedRpcResult> {
    const identity = this.requireIdentity(input);

    if ("ok" in identity) {
      return identity;
    }

    const idleMs = input.idleMinutes && input.idleMinutes > 0 ? input.idleMinutes * 60 * 1000 : identity.idleMs;
    let state = this.saveState({ ...identity, idleMs });

    if (this.isConnected(state) && state.codespaceName) {
      await this.touchActivity();

      return { ok: true, status: "running", codespaceName: state.codespaceName, created: false };
    }

    // A Codespace DevSpace already started is waited for, not refused; only a new wake is.
    if (state.lifecycle !== "starting") {
      const capRefusal = this.dailyCapRefusal(state, input.dailyHoursCap, Date.now());

      if (capRefusal) {
        return capRefusal;
      }
    }

    const client = codespacesPort().client(input.githubToken);

    if (state.codespaceName) {
      const known = await runGitHub(client.getCodespace(state.codespaceName));

      if (known.ok && !["Deleted", "Archived", "Moved"].includes(known.value.state)) {
        return this.startKnown(client, known.value);
      }

      if (!known.ok && known.error.status !== 404) {
        return fail(503, `GitHub could not report the Codespace: ${known.error.message}`);
      }

      // Deleted outside DevSpace: its worktrees went with it.
      await this.forgetCodespace("The Codespace was deleted outside DevSpace; changes that existed only there are gone.");
      state = this.loadState() ?? state;
    }

    // Find DevSpace's Codespace again before ever creating one (lost state, a retried create).
    const listed = await runGitHub(client.listRepoCodespaces(state.repo));

    if (!listed.ok) {
      return fail(503, `GitHub could not list Codespaces: ${listed.error.message}`);
    }

    const adoptable = listed.value.find(
      (codespace) =>
        codespace.displayName === DEVSPACE_CODESPACE_DISPLAY_NAME &&
        codespace.name !== excludeName &&
        !["Deleted", "Archived", "Moved", "Failed"].includes(codespace.state),
    );

    if (adoptable) {
      this.updateState({ codespaceName: adoptable.name, lifecycle: "starting", stopAttempts: 0 });

      return this.startKnown(client, adoptable);
    }

    // Only the caller can prepare the devcontainer (a GitHub write it makes once, not per wake).
    if (input.devcontainerPath === undefined) {
      return fail(BOOTSTRAP_REQUIRED_STATUS, "A Codespace has to be created; pass the DevSpace devcontainer to create it with.");
    }

    const createInput: CreateRepoCodespaceInput = {
      repo: state.repo,
      ref: input.ref,
      machine: input.machine ?? DEFAULT_MACHINE,
      idleTimeoutMinutes: GITHUB_BACKSTOP_IDLE_MINUTES,
      retentionPeriodMinutes: Math.min(14, Math.max(1, input.retentionDays ?? DEFAULT_RETENTION_DAYS)) * 24 * 60,
      displayName: DEVSPACE_CODESPACE_DISPLAY_NAME,
    };

    const created = await runGitHub(
      client.createRepoCodespace(input.devcontainerPath === undefined ? createInput : { ...createInput, devcontainerPath: input.devcontainerPath }),
    );

    if (!created.ok) {
      return fail(503, `GitHub could not create the Codespace: ${created.error.message}`);
    }

    // Persist the name before anything else can fail, so no retry creates a second one.
    this.updateState({ codespaceName: created.value.name, lifecycle: "starting", stopAttempts: 0 });
    this.noteMachineOn("created");
    await this.touchActivity();
    logCostEvent({ event: "runner.codespace.created", operationId: input.operationId, objectId: this.ctx.id.toString(), origin: "rpc", externalCalls: 3 });

    return { ok: true, status: "starting", codespaceName: created.value.name, created: true };
  }

  private async startKnown(client: CodespacesClient, codespace: Codespace): Promise<EnsureStartedRpcResult> {
    if (codespace.state === "Shutdown" || codespace.state === "ShuttingDown") {
      await this.noteObservedStop();
    }

    if (codespace.state === "Failed" || codespace.state === "Unavailable") {
      return fail(503, `The Codespace is ${codespace.state}; rebuild it.`);
    }

    if (codespace.state === "ShuttingDown") {
      // GitHub refuses a start until it is Shutdown: start nothing, and the caller asks again.
      this.updateState({ codespaceName: codespace.name, availableSeenAt: null });

      return { ok: true, status: "stopping", codespaceName: codespace.name, created: false };
    }

    if (codespace.state === "Shutdown") {
      const started = await runGitHub(client.startCodespace(codespace.name));

      if (!started.ok && started.error.status !== 409) {
        return fail(503, `GitHub could not start the Codespace: ${started.error.message}`);
      }

      this.updateState({ codespaceName: codespace.name, lifecycle: "starting", availableSeenAt: null, stopAttempts: 0 });
      this.noteMachineOn("started");
      await this.touchActivity();

      return { ok: true, status: "starting", codespaceName: codespace.name, created: false };
    }

    // Already up, or coming up, without a runner that has said hello.
    const nowMs = Date.now();
    const known = this.loadState();
    const availableSeenAt = codespace.state === "Available" ? (known?.availableSeenAt ?? nowMs) : null;
    this.updateState({ codespaceName: codespace.name, lifecycle: "starting", availableSeenAt, stopAttempts: 0 });
    this.noteMachineOn("adopted");

    if (availableSeenAt !== null && nowMs - availableSeenAt > RUNNER_STUCK_MS) {
      return this.stopUnreachable(client, codespace.name, nowMs - availableSeenAt);
    }

    // A caller waiting for a runner never keeps the machine alive: the idle alarm is armed once,
    // not pushed back by every retry.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.touchActivity();
    }

    return { ok: true, status: "starting", codespaceName: codespace.name, created: false };
  }

  /**
   * The Codespace is up but its runner never connected, so nothing can use it: stop it rather than
   * bill for it. Workspaces it holds keep their files on its disk (`needs_wake`); the next command
   * starts it again, and the runner with it.
   */
  private async stopUnreachable(client: CodespacesClient, name: string, upForMs: number): Promise<RpcErrorResult> {
    const stopped = await runGitHub(client.stopCodespace(name));
    const state = this.loadState();

    if (state) {
      for (const row of this.ownedRows()) {
        await this.workspaceStub({ organizationId: row.organization_id, workspaceId: row.workspace_id })
          .markNeedsWake({ organizationId: row.organization_id, userId: state.userId, repo: state.repo, reason: "Its Codespace was stopped because DevSpace could not connect to it." })
          .catch(() => undefined);
      }

      if (stopped.ok || stopped.error.status === 409) {
        this.saveState({ ...state, ...this.accrueUsage(state, Date.now()), lifecycle: "stopped", hello: null, availableSeenAt: null });

        if (state.runningSince !== null) {
          logMachineEvent({ event: "machine.off", runner: this.ctx.id.toString(), reason: "stopped" });
        }

        await this.ctx.storage.deleteAlarm();
      }
    }

    logCostEvent({ event: "runner.unreachable_stopped", objectId: this.ctx.id.toString(), origin: "rpc", terminalReason: stopped.ok ? "stopped" : `http_${stopped.error.status ?? "?"}` });
    const minutes = Math.max(1, Math.round(upForMs / 60_000));

    return fail(
      503,
      stopped.ok || stopped.error.status === 409
        ? `The Codespace ${name} was up for ${minutes} min but DevSpace never connected to it, so nothing could use it. DevSpace stopped it so it stops billing; the next command starts it again.`
        : `The Codespace ${name} is up but DevSpace never connected to it, and GitHub refused to stop it (${stopped.error.message}). Stop it from the dashboard.`,
    );
  }

  /** The Codespace is gone: release every workspace it held to the edge and clear it. */
  private async forgetCodespace(reason: string): Promise<ReadonlyArray<string>> {
    const state = this.loadState();
    const released: string[] = [];

    for (const row of this.ownedRows()) {
      if (state) {
        await this.workspaceStub({ organizationId: row.organization_id, workspaceId: row.workspace_id })
          .releaseToEdge({ organizationId: row.organization_id, userId: state.userId, repo: state.repo, reason })
          .catch(() => undefined);
      }

      this.deleteOwnedRow(row.workspace_id);
      released.push(row.workspace_id);
    }

    // Its worktrees went with it.
    this.ctx.storage.sql.exec("DELETE FROM runner_worktree_orgs");

    if (state) {
      this.saveState({ ...state, ...this.accrueUsage(state, Date.now()), codespaceName: null, lifecycle: "none", hello: null });

      if (state.runningSince !== null) {
        logMachineEvent({ event: "machine.off", runner: this.ctx.id.toString(), reason: "deleted" });
      }
    }

    await this.ctx.storage.deleteAlarm();

    return released;
  }

  // -------------------------------------------------------------------------
  // Handoff
  // -------------------------------------------------------------------------

  /**
   * Edge -> Codespace. A workspace whose worktree may hold changes the edge lacks
   * (`codespace`, `needs_wake`) is resumed on that worktree and never sent `handoff_in`.
   */
  public async handoffIn(input: HandoffInRpcInput): Promise<HandoffInRpcResult> {
    const identity = this.requireIdentity(input);

    if ("ok" in identity) {
      return identity;
    }

    if (!this.isConnected(identity)) {
      return fail(409, "DevSpace is not connected to the Codespace; start the Codespace and wait for it.");
    }

    if (this.ctx.storage.sql.exec("SELECT 1 FROM runner_discards WHERE workspace_id = ? AND done = 0", input.workspaceId).toArray().length > 0) {
      return fail(409, "This workspace's copy in the Codespace is still being discarded; retry shortly.");
    }

    const cached = this.ownedRow(input.workspaceId);

    if (cached && cached.organization_id !== input.organizationId) {
      return fail(403, "Forbidden: workspace belongs to a different organization.");
    }

    if (!cached && this.ownedRows().length >= MAX_OWNED_WORKSPACES) {
      // Rows are a cache: repair them before refusing for want of a slot.
      await this.reconcileAll();

      if (this.ownedRows().length >= MAX_OWNED_WORKSPACES) {
        return fail(409, `The Codespace already holds ${MAX_OWNED_WORKSPACES} workspaces.`);
      }
    }

    this.inFlight.add(input.workspaceId);

    try {
      return await this.admit(() => this.handoffInOnce(input, identity));
    } finally {
      this.inFlight.delete(input.workspaceId);
    }
  }

  private async handoffInOnce(input: HandoffInRpcInput, identity: RunnerState): Promise<HandoffInRpcResult> {
    const previous = this.ownedRow(input.workspaceId);

    const party = { organizationId: input.organizationId, userId: identity.userId, repo: identity.repo };
    const workspace = this.workspaceStub(input);

    for (let attempt = 1; attempt <= MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const prepared = await workspace.prepareHandoffIn(party);

      if (!prepared.ok) {
        return prepared;
      }

      const worktree = (this.loadState()?.hello?.worktrees ?? []).find((entry) => entry.workspaceId === input.workspaceId);
      const owner = prepared.ownership.owner;
      let mode: "fresh" | "resume";
      let applied = 0;

      if (owner !== "edge") {
        // A row here means this Codespace received the workspace, so its worktree is on disk
        // even if the runner's hello predates it.
        if (!worktree && !previous) {
          return fail(
            409,
            "The Codespace copy of this workspace no longer exists, and the copy kept outside the Codespace is older. Delete the Codespace and confirm discarding its changes to continue from the older copy.",
          );
        }

        mode = "resume";
      } else {
        // The edge owns it: always offer its files. The runner, which knows its disk, refuses
        // with unsynced_changes if the worktree holds work the edge never acknowledged.
        if (prepared.files.length > MAX_HANDOFF_FILES || prepared.totalBytes > MAX_HANDOFF_BYTES) {
          return fail(413, `The workspace's changes are too large to move to the Codespace (limit: ${MAX_HANDOFF_FILES} files, ${MAX_HANDOFF_BYTES} bytes).`);
        }

        const reply = await this.request(
          {
            type: "handoff_in",
            id: crypto.randomUUID(),
            workspaceId: input.workspaceId,
            repository: identity.repo,
            baseSha: prepared.baseSha,
            branch: prepared.branchName,
            files: [...prepared.files],
          },
          HANDOFF_TIMEOUT_MS,
        );

        if (!reply.ok) {
          if (reply.error.code === "unsynced_changes") {
            // The worktree holds work the edge never received. Never force over it.
            if (prepared.edgeChangedSinceSync || prepared.ownership.syncedVersion === null) {
              return fail(409, "Both the copy outside the Codespace and the copy inside it changed since they were last synced; resolve it before continuing in the Codespace.");
            }

            mode = "resume";
          } else {
            return fail(runnerErrorStatus(reply.error.code), `Moving the workspace to the Codespace failed: ${reply.error.message}`);
          }
        } else {
          mode = "fresh";
          applied = reply.body.kind === "handoff_in" ? reply.body.applied : 0;
          this.noteWorktree(input.workspaceId, prepared.baseSha);
        }
      }

      // Recorded before the claim: if this object dies in between, the alarm still syncs it back.
      // A fresh claim id per attempt: replies started for any earlier claim can never land on this one.
      const claimId = crypto.randomUUID();
      this.setOwnedRow(input, "claiming", claimId);
      const claimed = await workspace.claimForCodespace({ ...party, expectedVersion: prepared.ownership.version, mode, claimId });

      if (claimed.ok) {
        this.setOwnedRow(input, "owned");
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO runner_worktree_orgs (workspace_id, organization_id) VALUES (?, ?)",
          input.workspaceId,
          input.organizationId,
        );
        // A workspace id reused after a drop starts clean.
        this.ctx.storage.sql.exec("DELETE FROM runner_discards WHERE workspace_id = ?", input.workspaceId);
        await this.touchActivity();
        logCostEvent({ event: "runner.handoff_in", operationId: input.operationId, objectId: this.ctx.id.toString(), organizationId: input.organizationId, origin: "rpc", dirtyFiles: applied, terminalReason: mode });

        return { ok: true, mode, applied, ownership: claimed.ownership };
      }

      if (previous) {
        this.setOwnedRow(input, previous.status);
      } else {
        this.deleteOwnedRow(input.workspaceId);
      }

      // Only an edge edit racing the handoff is worth another attempt.
      if (claimed.status !== 409 || !claimed.error.startsWith("The workspace changed while it was being moved")) {
        return claimed;
      }
    }

    return fail(409, "The workspace kept changing while it was being moved to the Codespace; retry.");
  }

  /** Keeps the hello's worktree list current after this connection creates one. */
  private noteWorktree(workspaceId: string, baseSha: string): void {
    const state = this.loadState();

    if (!state?.hello) {
      return;
    }

    const others = state.hello.worktrees.filter((entry) => entry.workspaceId !== workspaceId);
    const worktrees = [...others, { workspaceId, baseSha, handedOut: true, lastUsedAt: Date.now() }];
    this.saveState({ ...state, hello: { ...state.hello, worktrees } });
  }

  /** Codespace -> edge for one workspace. Sequential by design; never run two at once. */
  private async syncBack(row: OwnedRow, state: RunnerState): Promise<SyncBackResult> {
    this.inFlight.add(row.workspace_id);

    try {
      return await this.syncBackOnce(row, state);
    } finally {
      this.inFlight.delete(row.workspace_id);
    }
  }

  private async syncBackOnce(row: OwnedRow, state: RunnerState): Promise<SyncBackResult> {
    const ref = { organizationId: row.organization_id, workspaceId: row.workspace_id };
    const party = { organizationId: row.organization_id, userId: state.userId, repo: state.repo };
    const workspace = this.workspaceStub(ref);

    if (this.hasRunningExec(row.workspace_id)) {
      // Its files are still changing: the worktree stays the only complete copy.
      await workspace.markNeedsWake({ ...party, reason: "A command was still running when the Codespace stopped." }).catch(() => undefined);

      return { outcome: "needs_wake", applied: 0, skipped: [{ path: ".", reason: "command_running" }] };
    }

    this.setOwnedRow(ref, "releasing");
    const reply = await this.request({ type: "handoff_out", id: crypto.randomUUID(), workspaceId: row.workspace_id }, HANDOFF_TIMEOUT_MS);

    // The workspace was dropped, re-created or claimed again while the reply was in flight.
    if (!this.isCurrentClaim(row)) {
      return SUPERSEDED;
    }

    if (!reply.ok || reply.body.kind !== "handoff_out") {
      if (!reply.ok && reply.error.code === "unknown_workspace") {
        // No worktree: let the marker decide rather than assume the Codespace still holds it.
        const owner = await this.reconcile(ref, true);

        if (owner === "edge" || owner === "gone") {
          return { outcome: owner, applied: 0, skipped: [] };
        }
      }

      this.setOwnedRow(ref, "owned");
      const reason = reply.ok ? "unexpected reply" : reply.error.message;
      await workspace.markNeedsWake({ ...party, reason: `Sync-back failed: ${reason}` }).catch(() => undefined);

      return { outcome: "needs_wake", applied: 0, skipped: [{ path: ".", reason: "sync_back_failed" }] };
    }

    const body = reply.body;

    // The claim travels with the report: WorkspaceDO refuses one meant for another claim.
    const applied = await workspace
      .applyHandoffOut({ ...party, claimId: row.claim_id, baseSha: body.baseSha, files: body.files, skipped: body.skipped })
      .catch(() => fail(500, "WorkspaceDO could not apply the sync-back."));

    if (!this.isCurrentClaim(row) || (!applied.ok && applied.error.startsWith("Superseded"))) {
      return SUPERSEDED;
    }

    if (applied.ok && applied.ownership.owner === "edge") {
      this.deleteOwnedRow(row.workspace_id);
      // Only now, with the edge holding everything this report carried, may the runner count
      // the worktree as synced. A lost acknowledgement only leaves it unsynced (never pruned).
      const ack = await this.request({ type: "handoff_ack", id: crypto.randomUUID(), workspaceId: row.workspace_id, tree: body.tree }, ACK_TIMEOUT_MS);

      if (!ack.ok || ack.body.kind !== "handoff_ack" || !ack.body.released) {
        logCostEvent({ event: "runner.handoff_ack.not_released", objectId: this.ctx.id.toString(), organizationId: row.organization_id, origin: "rpc", terminalReason: ack.ok ? "stale_tree" : ack.error.code });
      }

      return { outcome: "edge", applied: applied.applied, skipped: [] };
    }

    if (!applied.ok && (applied.status === 404 || (applied.status === 409 && applied.error.startsWith("The edge owns")))) {
      // The workspace is gone, or the edge already owns it (a claim that never landed).
      if (applied.status === 404) {
        await this.forgetGoneWorkspace(row.workspace_id);
      } else {
        this.deleteOwnedRow(row.workspace_id);
      }

      return { outcome: applied.status === 404 ? "gone" : "edge", applied: 0, skipped: [] };
    }

    this.setOwnedRow(ref, "owned");

    if (!applied.ok) {
      await workspace.markNeedsWake({ ...party, reason: `Sync-back was not applied: ${applied.error}` }).catch(() => undefined);

      return { outcome: "needs_wake", applied: 0, skipped: [{ path: ".", reason: "apply_failed" }] };
    }

    return { outcome: "needs_wake", applied: applied.applied, skipped: applied.skipped };
  }

  /** Explicit sync-back of one workspace, without stopping the Codespace. */
  public async handoffOut(input: HandoffOutRpcInput): Promise<HandoffOutRpcResult> {
    const foreign = this.refuseForeignCaller(input.userId);

    if (foreign) {
      return foreign;
    }

    return this.admit(() => this.handoffOutOnce({ organizationId: input.organizationId, workspaceId: input.workspaceId }));
  }

  private async handoffOutOnce(ref: WorkspaceRef): Promise<HandoffOutRpcResult> {
    const row = await this.requireOwned(ref);

    if ("ok" in row) {
      return row;
    }

    const state = this.loadState();

    if (!state || !this.isConnected(state)) {
      return fail(409, "DevSpace is not connected to the Codespace.");
    }

    if (this.hasRunningExec(ref.workspaceId)) {
      return fail(409, "A command is still running in this workspace; wait for it or cancel it first.");
    }

    const result = await this.syncBack(row, state);
    await this.touchActivity();

    if (result.outcome === "superseded") {
      return fail(409, "The workspace was dropped or claimed again while syncing back; nothing was applied.");
    }

    return { ok: true, ownership: result.outcome === "gone" ? "edge" : result.outcome, applied: result.applied, skipped: result.skipped };
  }

  /**
   * Sync every owned workspace back (sequentially), then stop the Codespace. A failed
   * or partial sync-back still stops it: its disk keeps the files and the workspace
   * is left `needs_wake`.
   */
  private syncBackAndStop(origin: "alarm" | "rpc", token: string | null): Promise<{ stopped: boolean; workspaces: StopOutcome[] }> {
    return this.drain("stop", () => this.syncBackAndStopOnce(origin, token));
  }

  private async syncBackAndStopOnce(origin: "alarm" | "rpc", token: string | null): Promise<{ stopped: boolean; workspaces: StopOutcome[] }> {
    const state = this.loadState();
    const workspaces: StopOutcome[] = [];

    if (!state?.codespaceName) {
      return { stopped: false, workspaces };
    }

    const connected = this.isConnected(state);
    await this.reconcileAll();

    for (const row of this.ownedRows()) {
      if (connected) {
        let result = await this.syncBack(row, state);

        // A new claim crossed this sync-back (a write arrived mid-stop): sync the new claim back.
        const current = this.ownedRow(row.workspace_id);

        if (result.outcome === "superseded" && current && this.isConnected(this.loadState())) {
          result = await this.syncBack(current, state);
        }

        workspaces.push({ workspaceId: row.workspace_id, outcome: result.outcome, reason: reasonOf(result) });
      } else {
        await this.workspaceStub({ organizationId: row.organization_id, workspaceId: row.workspace_id })
          .markNeedsWake({ organizationId: row.organization_id, userId: state.userId, repo: state.repo, reason: "DevSpace was not connected to the Codespace, so its changes could not be copied back." })
          .catch(() => undefined);
        workspaces.push({ workspaceId: row.workspace_id, outcome: "needs_wake", reason: "DevSpace was not connected to the Codespace, so its changes could not be copied back." });
      }
    }

    this.sendFrame({ type: "shutdown", reason: "idle stop" });
    let stopped = false;

    if (token) {
      const result = await runGitHub(codespacesPort().client(token).stopCodespace(state.codespaceName));
      stopped = result.ok || result.error.status === 404 || result.error.status === 409;

      if (!result.ok && !stopped) {
        logCostEvent({ event: "runner.stop_failed", objectId: this.ctx.id.toString(), origin, error: result.error.message });
      }
    }

    for (const socket of this.ctx.getWebSockets()) {
      socket.close(1000, "codespace stopping");
    }

    this.failPending("the Codespace is stopping");
    const latest = this.loadState() ?? state;

    // A stopped Codespace that still holds a workspace's latest files is exactly `needs_wake`:
    // whatever happened above (a superseded sync-back), no workspace is left marked as held by a
    // running Codespace.
    if (stopped) {
      for (const [index, entry] of workspaces.entries()) {
        const row = this.ownedRow(entry.workspaceId);

        if (!row || entry.outcome === "edge" || entry.outcome === "gone") {
          continue;
        }

        const reason = "Its Codespace stopped while changes were still arriving; they are on the Codespace's disk.";

        const marked = await this.workspaceStub({ organizationId: row.organization_id, workspaceId: row.workspace_id })
          .markNeedsWake({ organizationId: row.organization_id, userId: state.userId, repo: state.repo, reason: entry.reason ?? reason })
          .catch(() => null);

        if (marked?.ok && marked.ownership.owner === "needs_wake") {
          workspaces[index] = { workspaceId: entry.workspaceId, outcome: "needs_wake", reason: entry.reason ?? reason };
        }
      }
    }

    // Only a confirmed stop ends the machine's interval; an unconfirmed one leaves it running.
    const attempts = stopped ? 0 : (latest.stopAttempts ?? 0) + 1;
    let nextAlarmAt: number | null = null;

    if (stopped) {
      this.saveState({ ...latest, ...this.accrueUsage(latest, Date.now()), lifecycle: "stopped", hello: null, disconnectedAt: Date.now(), stopAttempts: 0 });

      if (latest.runningSince !== null) {
        logMachineEvent({ event: "machine.off", runner: this.ctx.id.toString(), reason: "stopped" });
      }
    } else {
      // Still DevSpace's to stop: its runner is refused meanwhile (refuseRunner).
      this.saveState({ ...latest, hello: null, disconnectedAt: Date.now(), stopAttempts: attempts });

      if (attempts < MAX_STOP_ATTEMPTS && this.env.AUTONOMOUS_JOBS_ENABLED === "true") {
        nextAlarmAt = Date.now() + STOP_RETRY_MS;
      }
    }

    if (nextAlarmAt === null) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(nextAlarmAt);
    }

    if (!stopped && nextAlarmAt === null) {
      // Bounded: DevSpace gives up here, and GitHub's own idle timer stops the Codespace.
      logCostEvent({ event: "runner.stop_abandoned", objectId: this.ctx.id.toString(), origin, terminalReason: `attempts_${attempts}` });
    }

    logCostEvent({
      event: "runner.sync_back_and_stop",
      objectId: this.ctx.id.toString(),
      origin,
      dirtyFiles: workspaces.length,
      terminalReason: stopped ? "stopped" : "stop_not_confirmed",
      nextAlarmAt: nextAlarmAt === null ? null : new Date(nextAlarmAt).toISOString(),
    });

    return { stopped, workspaces };
  }

  public async stopNow(input: StopRpcInput): Promise<StopRpcResult> {
    const identity = this.checkIdentity(input);

    if ("ok" in identity) {
      return identity;
    }

    const result = await this.exclusive(() => this.syncBackAndStop("rpc", input.githubToken));
    await this.mirror();

    return { ok: true, ...result };
  }

  public async destroyCodespace(input: DestroyCodespaceRpcInput): Promise<DestroyCodespaceRpcResult> {
    const identity = this.checkIdentity(input);

    if ("ok" in identity) {
      return identity;
    }

    const result = await this.exclusive(() => this.drain("destroy", () => this.destroyOnce(input)));
    await this.mirror();

    return result;
  }

  /**
   * Syncs back what it can, then deletes the Codespace. Works from WorkspaceDO's markers, not
   * only from this object's rows: the caller lists the workspaces it knows (from D1), and every
   * one still held by the Codespace afterwards is either the reason for a refusal or, with
   * force, released to the edge.
   */
  private async destroyOnce(input: DestroyCodespaceRpcInput): Promise<DestroyCodespaceRpcResult> {
    const state = this.loadState();

    if (!state) {
      return { ok: true, deleted: false, discarded: [] };
    }

    const targets = new Map<string, WorkspaceRef>();

    for (const row of this.ownedRows()) {
      targets.set(row.workspace_id, { organizationId: row.organization_id, workspaceId: row.workspace_id });
    }

    for (const ref of input.workspaces ?? []) {
      targets.set(ref.workspaceId, ref);
    }

    for (const ref of targets.values()) {
      await this.reconcile(ref);
    }

    if (this.isConnected(state)) {
      for (const row of this.ownedRows()) {
        await this.syncBack(row, state);
      }
    }

    const stranded: WorkspaceRef[] = [];

    for (const ref of targets.values()) {
      const owner = await this.reconcile(ref);

      if (owner === "codespace" || owner === "needs_wake") {
        stranded.push(ref);
      }
    }

    if (stranded.length > 0 && !input.force) {
      const ids = stranded.map((ref) => ref.workspaceId).join(", ");

      return {
        ...fail(409, `Workspaces ${ids} hold changes that exist only in the Codespace; destroying it needs force.`),
        status: 409,
        codespaceOnlyChanges: stranded.map((ref) => ref.workspaceId),
      };
    }

    let deleted = false;

    if (state.codespaceName) {
      this.sendFrame({ type: "shutdown", reason: "codespace deleted" });
      const result = await runGitHub(codespacesPort().client(input.githubToken).deleteCodespace(state.codespaceName));

      // Still there: it still holds those files, so nothing is released.
      if (!result.ok && result.error.status !== 404) {
        return fail(503, `GitHub could not delete the Codespace: ${result.error.message}`);
      }

      deleted = true;
    }

    const reason = "The Codespace was destroyed; changes that existed only there were discarded.";

    for (const ref of stranded) {
      await this.workspaceStub(ref)
        .releaseToEdge({ organizationId: ref.organizationId, userId: state.userId, repo: state.repo, reason })
        .catch(() => undefined);
      this.deleteOwnedRow(ref.workspaceId);
    }

    for (const socket of this.ctx.getWebSockets()) {
      socket.close(1000, "codespace deleted");
    }

    await this.forgetCodespace(reason);

    return { ok: true, deleted, discarded: stranded.map((ref) => ref.workspaceId) };
  }

  /** Destroy then create, as one step of the same single flight as ensureStarted. */
  public async rebuild(input: RebuildRpcInput): Promise<EnsureStartedRpcResult> {
    if (!this.isCodespacesEnabled()) {
      return fail(503, "Codespace mode is disabled.");
    }

    const identity = this.loadState() ? this.checkIdentity(input) : this.requireIdentity(input);

    if ("ok" in identity) {
      return identity;
    }

    const attempt = this.exclusive(async (): Promise<EnsureStartedRpcResult> => {
      const previousName = this.loadState()?.codespaceName ?? null;
      const destroyed = await this.drain("rebuild", () => this.destroyOnce(input));

      if (!destroyed.ok) {
        return destroyed;
      }

      // GitHub deletes asynchronously; the old Codespace may still be listed.
      return this.ensureStartedOnce(input, previousName);
    });

    this.starting = attempt;

    try {
      return await attempt;
    } finally {
      if (this.starting === attempt) {
        this.starting = null;
      }

      await this.mirror();
    }
  }

  /**
   * Asks GitHub once for the Codespace's real state and reconciles: a stop or delete DevSpace did
   * not make is recorded (workspaces it held become `needs_wake`). Never starts anything. For
   * status views that must be truthful without waking a Codespace.
   */
  public async observe(input: StopRpcInput): Promise<RunnerStatus | RpcErrorResult> {
    const identity = this.checkIdentity(input);

    if ("ok" in identity) {
      return identity.status === 404 ? this.getRunnerStatus() : identity;
    }

    await this.exclusive(async () => {
      const state = this.loadState();

      if (!state?.codespaceName || this.isConnected(state)) {
        return;
      }

      const known = await runGitHub(codespacesPort().client(input.githubToken).getCodespace(state.codespaceName));

      if (known.ok && (known.value.state === "Shutdown" || known.value.state === "ShuttingDown")) {
        await this.noteObservedStop();
      } else if (!known.ok && known.error.status === 404) {
        await this.forgetCodespace("The Codespace was deleted outside DevSpace; changes that existed only there are gone.");
      }
    });
    await this.mirror();

    return this.getRunnerStatus();
  }

  // -------------------------------------------------------------------------
  // File operations and commands
  // -------------------------------------------------------------------------

  public async fileOp(input: FileOpRpcInput): Promise<FileOpRpcResult> {
    const foreign = this.refuseForeignCaller(input.userId);

    if (foreign) {
      return foreign;
    }

    return this.admit(() => this.fileOpOnce(input));
  }

  private async fileOpOnce(input: FileOpRpcInput): Promise<FileOpRpcResult> {
    const row = await this.requireOwned(input);

    if ("ok" in row) {
      return row;
    }

    const reply = await this.request({ type: "file_op", id: crypto.randomUUID(), workspaceId: input.workspaceId, operation: input.operation }, FILE_OP_TIMEOUT_MS);
    await this.touchActivity();

    return reply.ok ? { ok: true, body: reply.body } : fail(runnerErrorStatus(reply.error.code), reply.error.message);
  }

  private hasRunningExec(workspaceId?: string): boolean {
    // The runner kills every command by MAX_EXEC_TIMEOUT_MS; older unfinished rows belong to a runner that died.
    const cutoff = Date.now() - MAX_EXEC_TIMEOUT_MS - 60_000;

    const rows = workspaceId
      ? this.ctx.storage.sql.exec<{ readonly n: number }>(
          "SELECT COUNT(*) AS n FROM runner_execs WHERE finished_at IS NULL AND started_at > ? AND workspace_id = ?",
          cutoff,
          workspaceId,
        )
      : this.ctx.storage.sql.exec<{ readonly n: number }>("SELECT COUNT(*) AS n FROM runner_execs WHERE finished_at IS NULL AND started_at > ?", cutoff);

    return rows.one().n > 0;
  }

  public async exec(input: ExecRpcInput): Promise<ExecRpcResult> {
    const foreign = this.refuseForeignCaller(input.userId);

    if (foreign) {
      return foreign;
    }

    return this.admit(() => this.execOnce(input));
  }

  private async execOnce(input: ExecRpcInput): Promise<ExecRpcResult> {
    const row = await this.requireOwned(input);

    if ("ok" in row) {
      return row;
    }

    const state = this.loadState();

    if (!state || !this.isConnected(state)) {
      return fail(409, "DevSpace is not connected to the Codespace.");
    }

    // Abuse backstop, not the spend guard (that is the daily hours cap).
    const nowMs = Date.now();
    const fresh = nowMs - state.execWindowStart < 60 * 60 * 1000;
    const used = fresh ? state.execsInWindow : 0;

    if (used >= MAX_EXECS_PER_HOUR) {
      return fail(429, `More than ${MAX_EXECS_PER_HOUR} commands in an hour; wait before running more.`);
    }

    this.saveState({ ...state, execWindowStart: fresh ? state.execWindowStart : nowMs, execsInWindow: used + 1 });

    const execId = `ex_${crypto.randomUUID().replaceAll("-", "")}`;
    this.ctx.storage.sql.exec("DELETE FROM runner_execs WHERE started_at < ?", nowMs - EXEC_ROW_RETENTION_MS);
    this.ctx.storage.sql.exec(
      "INSERT INTO runner_execs (exec_id, workspace_id, organization_id, command, started_at) VALUES (?, ?, ?, ?, ?)",
      execId,
      input.workspaceId,
      input.organizationId,
      input.command,
      nowMs,
    );
    this.resetBuffer(execId, 0);

    const request: ServerRequest = { type: "exec_request", id: crypto.randomUUID(), execId, workspaceId: input.workspaceId, command: input.command };

    const ack = await this.request(
      input.timeoutMs === undefined ? request : { ...request, timeoutMs: Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(1, input.timeoutMs)) },
      ACK_TIMEOUT_MS,
    );

    if (!ack.ok) {
      this.ctx.storage.sql.exec("DELETE FROM runner_execs WHERE exec_id = ?", execId);
      this.buffers.delete(execId);

      return fail(runnerErrorStatus(ack.error.code), `The command did not start: ${ack.error.message}`);
    }

    await this.touchActivity();
    await this.waitForOutcome(execId, input.waitMs);

    return this.execView(execId, 0);
  }

  public async pollExec(input: PollExecRpcInput): Promise<ExecRpcResult> {
    const row = this.execRow(input.execId);

    if (!row) {
      return fail(404, `Unknown exec "${input.execId}".`);
    }

    const foreign = this.refuseForeignCaller(input.userId);

    if (foreign) {
      return foreign;
    }

    if (row.organization_id !== input.organizationId) {
      return fail(403, "Forbidden: command belongs to a different organization.");
    }

    const fromOffset = Math.max(0, input.fromOffset ?? 0);
    const stored = readOutcome(row.outcome);
    const buffer = this.buffers.get(input.execId);
    let waitMs = input.waitMs;

    // Output that is not in memory (hibernation, eviction, or older than the buffer) is replayed by the runner.
    if (!buffer || fromOffset < buffer.startOffset) {
      const replay = this.resetBuffer(input.execId, fromOffset);

      const reply = await this.request(
        {
          type: "exec_request",
          id: crypto.randomUUID(),
          execId: input.execId,
          workspaceId: row.workspace_id,
          command: row.command,
          fromOffset,
          resumeOnly: true,
        },
        ACK_TIMEOUT_MS,
      );

      if (reply.ok) {
        // The replay follows the acknowledgement: a finished command ends with its exec_result,
        // a running one gets a moment for its buffered output to arrive.
        waitMs = Math.max(waitMs ?? 0, stored ? MAX_EXEC_WAIT_MS : 1000);
      } else if (stored) {
        replay.outcome = stored;
      } else if (reply.error.code === "not_found") {
        // The runner restarted: the command is gone and is never run again.
        const outcome: ExecOutcome = { reason: "lost", exitCode: null, signal: null, durationMs: Date.now() - row.started_at, error: "The Codespace's connection to DevSpace restarted and this command's result was lost. Nothing was run twice; run it again if you still need it." };
        replay.outcome = outcome;
        this.ctx.storage.sql.exec("UPDATE runner_execs SET finished_at = ?, outcome = ? WHERE exec_id = ?", Date.now(), JSON.stringify(outcome), input.execId);
      } else {
        this.buffers.delete(input.execId);

        return fail(runnerErrorStatus(reply.error.code), `Could not resume the command: ${reply.error.message}`);
      }
    }

    await this.touchActivity();
    await this.waitForOutcome(input.execId, waitMs);

    return this.execView(input.execId, fromOffset);
  }

  public async cancelExec(input: CancelExecRpcInput): Promise<CancelExecRpcResult> {
    const row = this.execRow(input.execId);

    if (!row) {
      return fail(404, `Unknown exec "${input.execId}".`);
    }

    const foreign = this.refuseForeignCaller(input.userId);

    if (foreign) {
      return foreign;
    }

    if (row.organization_id !== input.organizationId) {
      return fail(403, "Forbidden: command belongs to a different organization.");
    }

    // The runner answers with an exec_result whose reason is `cancelled`.
    return { ok: true, sent: row.finished_at === null && this.sendFrame({ type: "cancel", execId: input.execId }) };
  }

  private execRow(execId: string): ExecRow | null {
    return this.ctx.storage.sql.exec<ExecRow>("SELECT * FROM runner_execs WHERE exec_id = ?", execId).toArray()[0] ?? null;
  }

  private resetBuffer(execId: string, offset: number): ExecBuffer {
    const buffer: ExecBuffer = { startOffset: offset, endOffset: offset, chunks: [], outcome: null };
    this.buffers.delete(execId);
    this.buffers.set(execId, buffer);

    // Bounded memory: the least recently started buffers go first; the runner can replay them.
    while (this.buffers.size > MAX_BUFFERED_EXECS) {
      const oldest = this.buffers.keys().next().value;

      if (oldest === undefined) {
        break;
      }

      this.buffers.delete(oldest);
    }

    return buffer;
  }

  private appendOutput(execId: string, offset: number, data: string): void {
    const buffer = this.buffers.get(execId);

    // No buffer: nobody is reading this command right now. pollExec replays it on demand.
    if (!buffer) {
      return;
    }

    let bytes = encoder.encode(data);
    let at = offset;

    if (at < buffer.endOffset) {
      // Overlap from a replay: keep only the new tail.
      const skip = buffer.endOffset - at;

      if (skip >= bytes.byteLength) {
        return;
      }

      bytes = bytes.subarray(skip);
      at = buffer.endOffset;
    } else if (at > buffer.endOffset) {
      // A gap we can never fill from memory: restart the buffer at this offset.
      buffer.chunks = [];
      buffer.startOffset = at;
    }

    // The cap holds even for one chunk: keep only its tail.
    if (bytes.byteLength > MAX_BUFFERED_OUTPUT_BYTES) {
      const excess = bytes.byteLength - MAX_BUFFERED_OUTPUT_BYTES;
      bytes = bytes.subarray(excess);
      at += excess;
      buffer.chunks = [];
      buffer.startOffset = at;
    }

    buffer.chunks.push({ offset: at, bytes });
    buffer.endOffset = at + bytes.byteLength;

    while (buffer.endOffset - buffer.startOffset > MAX_BUFFERED_OUTPUT_BYTES && buffer.chunks.length > 1) {
      const dropped = buffer.chunks.shift();
      buffer.startOffset = buffer.chunks[0]?.offset ?? buffer.endOffset;

      if (!dropped) {
        break;
      }
    }

    this.wakeExecWaiters(execId);
  }

  private wakeExecWaiters(execId: string): void {
    const waiters = this.execWaiters.get(execId);

    if (!waiters) {
      return;
    }

    this.execWaiters.delete(execId);

    for (const wake of waiters) {
      wake();
    }
  }

  /** Bounded wait inside one RPC; the caller polls again with `pollExec` for longer commands. */
  private async waitForOutcome(execId: string, waitMs: number | undefined): Promise<void> {
    const deadline = Date.now() + Math.min(MAX_EXEC_WAIT_MS, Math.max(0, waitMs ?? 0));

    while (!this.buffers.get(execId)?.outcome && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        const waiters = this.execWaiters.get(execId) ?? new Set<() => void>();
        waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
        this.execWaiters.set(execId, waiters);
      });
    }
  }

  private execView(execId: string, fromOffset: number): ExecRpcResult {
    const buffer = this.buffers.get(execId);
    const row = this.execRow(execId);
    const outcome = buffer?.outcome ?? readOutcome(row?.outcome ?? null);

    if (!buffer) {
      return { ok: true, execId, status: outcome ? "finished" : "running", output: "", fromOffset, nextOffset: fromOffset, truncated: true, outcome };
    }

    const start = Math.max(fromOffset, buffer.startOffset);
    const parts: Uint8Array[] = [];

    for (const chunk of buffer.chunks) {
      const end = chunk.offset + chunk.bytes.byteLength;

      if (end <= start) {
        continue;
      }

      parts.push(chunk.offset >= start ? chunk.bytes : chunk.bytes.subarray(start - chunk.offset));
    }

    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const joined = new Uint8Array(total);
    let cursor = 0;

    for (const part of parts) {
      joined.set(part, cursor);
      cursor += part.byteLength;
    }

    return {
      ok: true,
      execId,
      status: outcome ? "finished" : "running",
      output: decoder.decode(joined),
      fromOffset: start,
      nextOffset: Math.max(start, buffer.endOffset),
      truncated: fromOffset < buffer.startOffset,
      outcome,
    };
  }

  // -------------------------------------------------------------------------
  // Idle alarm
  // -------------------------------------------------------------------------

  private async tokenForUser(userId: string): Promise<string | null> {
    const rows = await createDb(this.env.DB)
      .select({ accessToken: account.accessToken })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
      .limit(1);

    return rows[0]?.accessToken ?? null;
  }

  /**
   * The one idle alarm: sync back, stop, never reschedule. Errors are caught so the
   * platform does not retry it; every step is idempotent if it runs twice anyway.
   */
  override async alarm(): Promise<void> {
    if (this.env.AUTONOMOUS_JOBS_ENABLED !== "true") {
      return;
    }

    const state = this.loadState();

    if (!state?.codespaceName || state.lifecycle === "stopped" || state.lifecycle === "none") {
      return;
    }

    // Booting is not idleness: a Codespace still coming up gets until the boot deadline for its
    // runner to dial in (its hello arms a fresh idle alarm). One bounded re-arm, never more: a
    // runner that has not arrived by then is not coming, and the machine is stopped.
    const bootDeadline = (state.startRequestedAt ?? 0) + BOOT_GRACE_MS;

    if (state.lifecycle === "starting" && !this.isConnected(state) && Date.now() < bootDeadline) {
      await this.ctx.storage.setAlarm(bootDeadline);
      logCostEvent({ event: "runner.alarm.skipped", objectId: this.ctx.id.toString(), origin: "alarm", terminalReason: "booting", nextAlarmAt: new Date(bootDeadline).toISOString() });

      return;
    }

    // A command can only be running on a runner that is there.
    if (this.isConnected(state) && this.hasRunningExec()) {
      // Its exec_result is activity and arms a fresh alarm; if the runner died instead,
      // GitHub's idle timer stops the Codespace.
      // Never leave the Codespace up without an alarm: check again one idle period later. Bounded:
      // a running row ends with its result, with a hello that no longer lists it, or at the
      // runner's 10-minute limit, after which it no longer counts.
      const nowMs = Date.now();
      await this.ctx.storage.setAlarm(nowMs + state.idleMs);
      logCostEvent({ event: "runner.alarm.skipped", objectId: this.ctx.id.toString(), origin: "alarm", terminalReason: "command_running", nextAlarmAt: new Date(nowMs + state.idleMs).toISOString() });

      return;
    }

    try {
      const token = await this.tokenForUser(state.userId).catch(() => null);
      await this.exclusive(() => this.syncBackAndStop("alarm", token));
      await this.mirror();
    } catch (err) {
      logCostEvent({ event: "runner.alarm.failed", objectId: this.ctx.id.toString(), origin: "alarm", error: err instanceof Error ? err.message : String(err) });
    }
  }
}
