import type { ExecEndReason, FileOperation, RunnerResultBody, WorktreeSummary } from "@devspace/core";
import type { RpcErrorResult, WorkspaceOwnership } from "./workspace-rpc.ts";

/**
 * One RepoRunnerDO per (user, repository). A Codespace belongs to a GitHub user and
 * repository, not to a DevSpace organization; tenant checks stay in WorkspaceDO.
 */
export function buildRepoRunnerKey(userId: string, repo: string): string {
  return `${userId}:${repo.toLowerCase()}`;
}

/** Marks DevSpace's Codespace so it can be found again among the user's own. */
export const DEVSPACE_CODESPACE_DISPLAY_NAME = "devspace-runner";

/** Headers the Worker sets on the connect request it forwards, after authenticating the runner. */
export const RUNNER_CONNECT_HEADERS = {
  userId: "x-devspace-user-id",
  repo: "x-devspace-repo",
  codespaceName: "x-codespace-name",
} as const;

export interface RunnerIdentity {
  readonly userId: string;
  readonly repo: string;
}

export interface EnsureStartedRpcInput extends RunnerIdentity {
  readonly operationId: string;
  readonly githubToken: string;
  /** Branch the Codespace is created on, if one has to be created. */
  readonly ref: string;
  readonly machine?: string;
  readonly devcontainerPath?: string | undefined;
  readonly idleMinutes?: number;
  readonly retentionDays?: number;
  /** The repository's daily hours cap: a wake is refused once today's Codespace time reaches it. */
  readonly dailyHoursCap?: number;
}

/**
 * `running`: the runner is connected and has said hello.
 * `starting`: the Codespace is being created or started, or is up but its runner has not connected yet.
 * `stopping`: GitHub is still shutting it down; call again shortly.
 */
export type EnsureStartedRpcResult =
  | {
      readonly ok: true;
      readonly status: "running" | "starting" | "stopping";
      readonly codespaceName: string;
      readonly created: boolean;
    }
  | CodespaceOnlyChangesError
  | RpcErrorResult;

/**
 * ensureStarted's answer when a Codespace has to be created and the input named no devcontainer:
 * a Codespace without DevSpace's devcontainer never starts a runner. Prepare the bootstrap branch
 * (runner-bootstrap.ts) and ask again.
 */
export const BOOTSTRAP_REQUIRED_STATUS = 428;

/**
 * A destroy or rebuild refused without `force`: these workspaces hold changes that exist only in
 * the Codespace, so the caller can name what would be lost before asking again with `force`.
 */
export interface CodespaceOnlyChangesError extends RpcErrorResult {
  readonly status: 409;
  readonly codespaceOnlyChanges: ReadonlyArray<string>;
}

export type CodespaceLifecycle = "none" | "starting" | "running" | "stopped";

export interface RunnerStatus {
  readonly ok: true;
  readonly codespaceName: string | null;
  readonly lifecycle: CodespaceLifecycle;
  readonly connected: boolean;
  readonly runnerVersion: string | null;
  readonly worktrees: ReadonlyArray<WorktreeSummary>;
  readonly ownedWorkspaces: ReadonlyArray<{ readonly workspaceId: string; readonly status: OwnedWorkspaceStatus }>;
  readonly lastActivityAt: number | null;
  /** When the idle alarm will stop the Codespace; null when no alarm is set. */
  readonly idleStopAt: number | null;
  /** Codespace time today: from DevSpace's start request to a confirmed stop, open interval included. */
  readonly secondsUsedToday: number;
  /** When DevSpace last asked GitHub to create or start the Codespace. */
  readonly startRequestedAt: number | null;
  readonly execsThisHour: number;
  /** Command output held in memory right now (bounded; older output is replayed by the runner). */
  readonly bufferedOutputBytes: number;
}

/**
 * `claiming`: handed in, WorkspaceDO not yet confirmed; the runner refuses writes.
 * `owned`: the Codespace is authoritative; the runner accepts writes.
 * `releasing`: a sync-back is in flight; the runner refuses writes.
 */
export type OwnedWorkspaceStatus = "claiming" | "owned" | "releasing";

export interface WorkspaceRef {
  readonly organizationId: string;
  readonly workspaceId: string;
}

export interface HandoffInRpcInput extends RunnerIdentity, WorkspaceRef {
  readonly operationId: string;
}

export type HandoffInRpcResult =
  | {
      readonly ok: true;
      /** `fresh`: edge files were handed in. `resume`: the worktree already held the workspace. */
      readonly mode: "fresh" | "resume";
      readonly applied: number;
      readonly ownership: WorkspaceOwnership;
    }
  | RpcErrorResult;

/**
 * The DevSpace user making a call that uses the Codespace. Only the Codespace's owner may: a
 * teammate in the same organization can neither read through it nor keep it awake.
 */
export interface RunnerCaller {
  readonly userId: string;
}

export interface FileOpRpcInput extends WorkspaceRef, RunnerCaller {
  readonly operation: FileOperation;
}

export type FileOpRpcResult = { readonly ok: true; readonly body: RunnerResultBody } | RpcErrorResult;

export interface ExecRpcInput extends WorkspaceRef, RunnerCaller {
  readonly command: string;
  readonly timeoutMs?: number;
  /** How long to wait for the command to finish before returning `running`; capped at MAX_EXEC_WAIT_MS. */
  readonly waitMs?: number;
}

export interface PollExecRpcInput extends RunnerCaller {
  readonly organizationId: string;
  readonly execId: string;
  /** Byte offset in the combined output to resume from. */
  readonly fromOffset?: number;
  readonly waitMs?: number;
}

export interface ExecOutcome {
  /** `lost`: the runner restarted and no longer knows the command. */
  readonly reason: ExecEndReason | "lost";
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly error?: string;
}

export type ExecRpcResult =
  | {
      readonly ok: true;
      readonly execId: string;
      readonly status: "running" | "finished";
      /** Combined stdout and stderr from `fromOffset` to `nextOffset`. */
      readonly output: string;
      readonly fromOffset: number;
      readonly nextOffset: number;
      /** True when output before `fromOffset`'s available start was dropped. */
      readonly truncated: boolean;
      readonly outcome: ExecOutcome | null;
    }
  | RpcErrorResult;

export interface CancelExecRpcInput extends RunnerCaller {
  readonly organizationId: string;
  readonly execId: string;
}

export type CancelExecRpcResult = { readonly ok: true; readonly sent: boolean } | RpcErrorResult;

export interface HandoffOutRpcInput extends WorkspaceRef, RunnerCaller {}

export type HandoffOutRpcResult =
  | {
      readonly ok: true;
      readonly ownership: WorkspaceOwnership["owner"];
      readonly applied: number;
      readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
    }
  | RpcErrorResult;

/** `superseded`: the reply crossed a drop, a re-created workspace or a new claim, and was discarded. */
/** What a stop did with one workspace; `reason` says why it is not back on the edge. */
export interface StopOutcome {
  readonly workspaceId: string;
  readonly outcome: SyncBackOutcome;
  readonly reason?: string | undefined;
}

export type SyncBackOutcome = "edge" | "needs_wake" | "gone" | "superseded";

export interface StopRpcInput extends RunnerIdentity {
  readonly githubToken: string;
}

export type StopRpcResult =
  | {
      readonly ok: true;
      readonly stopped: boolean;
      readonly workspaces: ReadonlyArray<StopOutcome>;
    }
  | RpcErrorResult;

export interface DestroyCodespaceRpcInput extends RunnerIdentity {
  readonly githubToken: string;
  /** Required to discard changes that exist only in the Codespace (workspaces left `needs_wake`). */
  readonly force?: boolean;
  /**
   * Every workspace the caller knows for this user and repository (from D1). Checked against
   * WorkspaceDO's marker, so a destroy never depends only on this object's own records.
   */
  readonly workspaces?: ReadonlyArray<WorkspaceRef>;
}

export type DropWorkspaceRpcResult =
  | {
      readonly ok: true;
      /** True or false once the runner answered; null when it is away and will discard on reconnect. */
      readonly worktreeRemoved: boolean | null;
    }
  | RpcErrorResult;

export type DestroyCodespaceRpcResult =
  | {
      readonly ok: true;
      readonly deleted: boolean;
      /** Workspaces whose Codespace-only changes were discarded because `force` was set. */
      readonly discarded: ReadonlyArray<string>;
    }
  | CodespaceOnlyChangesError
  | RpcErrorResult;

export interface RebuildRpcInput extends DestroyCodespaceRpcInput, Omit<EnsureStartedRpcInput, "githubToken"> {}
