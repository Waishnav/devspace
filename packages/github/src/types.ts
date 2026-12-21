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
import type { PollOptions, ShadowRefCleanup } from "./verify.ts";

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
  /** From `--cmd`; sent as the workflow's `command` input. Callers check the workflow declares it. */
  readonly command?: string;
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
    options?: PollOptions,
  ) => Effect.Effect<VerifyRunResult, GitHubApiError>;
  /** Deletes a `devspace/*` shadow branch whose head is one of `verifyCommits`; see verify.ts. */
  readonly deleteShadowRef: (
    repoFullName: string,
    shadowRef: string,
    verifyCommits: ReadonlySet<string>,
  ) => Effect.Effect<ShadowRefCleanup, GitHubApiError>;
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
