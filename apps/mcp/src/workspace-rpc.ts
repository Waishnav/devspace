import type {
  BashExecutionOutput,
  EditBlock,
  WorkspaceDiffSummary,
  WorkspaceMetadata,
} from "@devspace/core";
import type { CallSignal } from "./telemetry.ts";

export type RpcErrorStatus = 400 | 403 | 404 | 409 | 413 | 500 | 503;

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
