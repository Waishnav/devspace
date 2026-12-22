import type {
  BashExecutionOutput,
  EditBlock,
  WorkspaceDiffSummary,
  WorkspaceMetadata,
} from "@devspace/core";
import type { CallSignal } from "./telemetry.ts";

export type RpcErrorStatus = 400 | 403 | 404 | 409 | 413 | 428 | 429 | 500 | 503;

export interface RpcErrorResult {
  readonly ok: false;
  readonly status: RpcErrorStatus;
  readonly error: string;
}

export interface OpenWorkspaceRpcInput {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly repo: string;
  readonly ref?: string;
  readonly branch?: string;
  readonly task?: string;
  readonly githubToken: string;
  readonly githubLogin?: string;
}

export interface SerializedWorkspaceFile {
  readonly path: string;
  readonly content: string;
}

export interface HydrateSnapshotRpcInput {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly branch?: string;
  readonly task?: string;
  readonly skippedFilesCount: number;
  readonly files: ReadonlyArray<SerializedWorkspaceFile>;
}

export type OpenWorkspaceRpcResult =
  | {
      readonly ok: true;
      readonly needsApiHydration: true;
    }
  | {
      readonly ok: true;
      readonly needsApiHydration?: false;
      readonly resumed: boolean;
      readonly metadata: WorkspaceMetadata;
      readonly hydratedFileCount: number;
      readonly skippedFilesCount: number;
      readonly topLevel: ReadonlyArray<string>;
      readonly agentsContent: string | null;
      readonly diff: WorkspaceDiffSummary;
    }
  | RpcErrorResult;

export interface ReadFileRpcInput {
  readonly organizationId: string;
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
}

export type ReadFileRpcResult =
  | {
      readonly ok: true;
      readonly content: string;
    }
  | RpcErrorResult;

export interface WriteFileRpcInput {
  readonly organizationId: string;
  readonly path: string;
  readonly content: string;
}

export type WriteFileRpcResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly bytes: number;
    }
  | RpcErrorResult;

export interface EditFileRpcInput {
  readonly organizationId: string;
  readonly path: string;
  readonly edits: ReadonlyArray<EditBlock>;
}

export type EditFileRpcResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly appliedCount: number;
    }
  | RpcErrorResult;

export interface ExecBashRpcInput {
  readonly organizationId: string;
  readonly command: string;
  readonly githubToken?: string;
}

export type ExecBashRpcResult =
  | ({
      readonly ok: true;
      /** What the command ran into, for the Worker's routing telemetry. */
      readonly signals: ReadonlyArray<CallSignal>;
      /**
       * It changed something a second run would change again: a file or the branch, or GitHub
       * (`gh`, `git push`, `devspace verify`). Only a command without side effects may be re-run in the Codespace.
       */
      readonly sideEffects: boolean;
    } & BashExecutionOutput)
  | RpcErrorResult;

export type DiffRpcResult =
  | {
      readonly ok: true;
      readonly diff: WorkspaceDiffSummary;
    }
  | RpcErrorResult;

export type WorkspaceStatusRpcResult =
  | {
      readonly ok: true;
      readonly metadata: WorkspaceMetadata;
      readonly diff: WorkspaceDiffSummary;
    }
  | RpcErrorResult;

export type VerifyPayloadRpcResult =
  | {
      readonly ok: true;
      readonly metadata: WorkspaceMetadata;
      readonly diff: WorkspaceDiffSummary;
      readonly dirtyFiles: ReadonlyArray<SerializedWorkspaceFile>;
    }
  | RpcErrorResult;

export type MetadataRpcResult =
  | {
      readonly ok: true;
      readonly metadata: WorkspaceMetadata;
    }
  | RpcErrorResult;

export interface DestroyWorkspaceOptions {
  /** Required while a Codespace holds the workspace: its changes there are discarded. */
  readonly discardCodespaceChanges?: boolean;
}

export type DestroyWorkspaceRpcResult =
  | { readonly ok: true; readonly deleted: false }
  | {
      readonly ok: true;
      readonly deleted: true;
      /** What the caller needs to clean up the workspace's shadow branch after the wipe. */
      readonly repo: string;
      readonly userId: string;
    }
  | RpcErrorResult;

export function buildWorkspaceDoName(organizationId: string, workspaceId: string): string {
  return `${organizationId}:${workspaceId}`;
}

// ---------------------------------------------------------------------------
// Ownership handoff (Codespace mode). Called only by RepoRunnerDO.
// ---------------------------------------------------------------------------

/**
 * Who holds the authoritative copy of the workspace's files:
 * - `edge`: the Edge VFS; it accepts writes.
 * - `codespace`: the runner's worktree; the edge refuses writes.
 * - `needs_wake`: the Codespace holds changes the edge does not have (a sync-back
 *   was missed or partial). The edge still refuses writes; the next call wakes the
 *   Codespace and resumes on its worktree, never handing edge files in over it.
 */
export type WorkspaceOwner = "edge" | "codespace" | "needs_wake";

export interface WorkspaceOwnership {
  readonly owner: WorkspaceOwner;
  /** When the edge last received a complete sync-back. */
  readonly syncedAt: string | null;
  /** Bumped by every edge mutation and every ownership change; guards the handoff. */
  readonly version: number;
  /** `version` right after the last complete sync-back. */
  readonly syncedVersion: number | null;
  /**
   * Identifies the Codespace claim currently holding the workspace. A sync-back must carry it,
   * so a reply that crosses a drop, a re-created workspace or a new claim is never applied.
   */
  readonly claimId?: string | null;
  readonly reason: string | null;
  /** Changes the last sync-back could not carry to the edge; null after a complete one. */
  readonly unsynced?: ReadonlyArray<HandoffSkippedFile> | null;
  /**
   * One or two plain lines for the model about something it cannot see (a partial sync-back, a
   * missed one, Codespace changes discarded), shown with the next tool result for this workspace
   * and then cleared.
   */
  readonly notice?: string | null;
}

/** Identifies the runner side: tenant checks stay in WorkspaceDO. */
export interface HandoffParty {
  readonly organizationId: string;
  readonly userId: string;
  readonly repo: string;
}

export interface HandoffInFile {
  readonly path: string;
  /** Null means the file is deleted on the edge. */
  readonly content: string | null;
}

export type PrepareHandoffInRpcResult =
  | {
      readonly ok: true;
      readonly ownership: WorkspaceOwnership;
      readonly baseSha: string;
      /** The working branch; the runner puts the worktree on it so a push from the Codespace lands there. */
      readonly branchName: string;
      readonly files: ReadonlyArray<HandoffInFile>;
      readonly totalBytes: number;
      /** True when the edge accepted writes after its last complete sync-back. */
      readonly edgeChangedSinceSync: boolean;
    }
  | RpcErrorResult;

export interface ClaimForCodespaceRpcInput extends HandoffParty {
  /** `ownership.version` from prepareHandoffIn; the claim fails if the edge changed since. */
  readonly expectedVersion: number;
  /** `fresh`: the edge files were just handed in. `resume`: the worktree already holds the workspace. */
  readonly mode: "fresh" | "resume";
  readonly claimId: string;
}

export interface ApplyHandoffOutRpcInput extends HandoffParty {
  /** The claim the sync-back was started for; anything else is stale and not applied. */
  readonly claimId: string | null;
  readonly baseSha: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly change: "added" | "modified" | "deleted"; readonly content: string | null }>;
  readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string; readonly bytes?: number }>;
}

export interface HandoffSkippedFile {
  readonly path: string;
  readonly reason: string;
  readonly bytes?: number;
}

const SKIP_REASONS: ReadonlyMap<string, string> = new Map([
  ["file_too_large", "larger than the 1 MiB file limit"],
  ["handoff_too_large", "over the 20 MiB sync-back limit"],
  ["too_many_files", "over the changed-file limit"],
  ["binary", "a binary file"],
  ["unsupported_type", "not a regular file"],
  ["invalid_path", "an invalid path"],
  ["base_mismatch", "the Codespace is on a different base commit"],
  ["command_running", "a command was still running"],
  ["sync_back_failed", "the sync-back failed"],
  ["apply_failed", "the edge could not apply it"],
]);

/** "big.bin (larger than the 1 MiB file limit, 1048586 bytes), and 2 more" */
export function describeUnsynced(files: ReadonlyArray<HandoffSkippedFile>): string {
  const shown = files.slice(0, 5).map((file) => {
    const why = SKIP_REASONS.get(file.reason) ?? file.reason;
    const name = file.path === "." ? "the workspace" : file.path;

    return `${name} (${why}${file.bytes === undefined ? "" : `, ${file.bytes} bytes`})`;
  });

  return files.length > 5 ? `${shown.join(", ")}, and ${files.length - 5} more` : shown.join(", ");
}

export type ApplyHandoffOutRpcResult =
  | {
      readonly ok: true;
      readonly ownership: WorkspaceOwnership;
      readonly applied: number;
      /** Reported by the runner or refused here; any entry leaves the workspace `needs_wake`. */
      readonly skipped: ReadonlyArray<HandoffSkippedFile>;
    }
  | RpcErrorResult;

export interface OwnershipChangeRpcInput extends HandoffParty {
  readonly reason: string;
}

export type OwnershipRpcResult =
  | {
      readonly ok: true;
      readonly ownership: WorkspaceOwnership;
    }
  | RpcErrorResult;

export type RoutingRpcResult =
  | {
      readonly ok: true;
      readonly metadata: WorkspaceMetadata;
      readonly ownership: WorkspaceOwnership;
    }
  | RpcErrorResult;

export interface TakeNoticeRpcInput {
  readonly organizationId: string;
  /** The notice as delivered; cleared only if it is still the current one. */
  readonly notice: string;
}
