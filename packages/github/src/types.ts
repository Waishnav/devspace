import type {
  FileChange,
  GhRpcRequest,
  GhRpcResult,
  GitHubApiError,
  RepoSetupState,
  RepoSummary,
  VerifyRunResult,
} from "@devspace/core";
import type { Effect } from "effect";

export interface HydratedRepoSnapshot {
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly defaultBranch: string;
  readonly files: ReadonlyMap<string, string>;
  readonly skippedFilesCount: number;
  readonly setupState: RepoSetupState;
}

export interface PushChangesInput {
  readonly repo: string;
  readonly baseSha: string;
  readonly targetRef: string;
  readonly changes: ReadonlyArray<FileChange>;
  readonly currentFiles: ReadonlyMap<string, string>;
  readonly commitMessage: string;
  readonly force?: boolean;
}

export interface PushChangesResult {
  readonly commitSha: string;
  readonly ref: string;
}

export interface VerifyDispatchInput {
  readonly repo: string;
  readonly shadowRef: string;
  readonly commitSha: string;
  readonly target: string;
  readonly hasDevspaceWorkflow: boolean;
  readonly waitSeconds: number;
}

export interface GitHubGateway {
  readonly listRepos: (limit?: number) => Effect.Effect<ReadonlyArray<RepoSummary>, GitHubApiError>;
  /**
   * Whether DevSpace's GitHub App can write to the repo. Always true for tokens that
   * are not app user tokens, whose access is not scoped by installations.
   */
  readonly isAppInstalledOn: (repoFullName: string) => Effect.Effect<boolean, GitHubApiError>;
  readonly hydrateRepo: (
    repoFullName: string,
    ref?: string,
  ) => Effect.Effect<HydratedRepoSnapshot, GitHubApiError>;
  readonly pushChangesToRef: (
    input: PushChangesInput,
  ) => Effect.Effect<PushChangesResult, GitHubApiError>;
  readonly verifyShadowRef: (
    input: VerifyDispatchInput,
  ) => Effect.Effect<VerifyRunResult, GitHubApiError>;
  readonly pollVerifyRun: (
    repoFullName: string,
    runId: string,
    waitSeconds: number,
  ) => Effect.Effect<VerifyRunResult, GitHubApiError>;
  readonly executeGh: (request: GhRpcRequest) => Effect.Effect<GhRpcResult, GitHubApiError>;
  readonly gitLogRemote: (
    repoFullName: string,
    ref: string,
    limit: number,
  ) => Effect.Effect<string, GitHubApiError>;
  readonly gitShowRemote: (
    repoFullName: string,
    spec: string,
  ) => Effect.Effect<string, GitHubApiError>;
}
