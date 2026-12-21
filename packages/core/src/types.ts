export type OrgRole = "owner" | "admin" | "member";

export interface AuthenticatedPrincipal {
  readonly userId: string;
  readonly organizationId: string;
  readonly role: OrgRole;
  readonly githubLogin: string;
  readonly githubToken?: string;
}

export interface RepoIdentifier {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
}

export interface RepoSummary {
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly private: boolean;
  readonly description: string;
  readonly hasDevspaceWorkflow: boolean;
  readonly updatedAt: string;
}

export interface RepoSetupState {
  readonly hasDevspaceWorkflow: boolean;
  /** The verify workflow declares a `command` input, so `devspace verify --cmd` can pass one. */
  readonly supportsVerifyCommand: boolean;
  readonly hasDevspaceDevcontainer: boolean;
  readonly hasAgentsFile: boolean;
  readonly workflowPaths: ReadonlyArray<string>;
  readonly agentsFiles: ReadonlyArray<string>;
}

export type WorkspaceLifecycleState = "hydrating" | "ready" | "expired";

export interface WorkspaceMetadata {
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly branchName: string;
  readonly task?: string;
  readonly status?: WorkspaceLifecycleState;
  readonly operationId?: string;
  readonly expiresAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly setupState: RepoSetupState;
}

export interface EditBlock {
  readonly oldText: string;
  readonly newText: string;
}

export type FileChangeKind = "added" | "modified" | "deleted";

export interface FileChange {
  readonly path: string;
  readonly kind: FileChangeKind;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string;
}

export interface WorkspaceDiffSummary {
  readonly workspaceId: string;
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly files: ReadonlyArray<FileChange>;
  readonly unifiedDiff: string;
}

export type VerifyRunState = "queued" | "in_progress" | "passed" | "failed" | "cancelled" | "no_ci";

export interface VerifyRunResult {
  readonly runId: string;
  readonly status: VerifyRunState;
  readonly shadowRef: string;
  readonly commitSha: string;
  readonly workflowName: string;
  readonly target: string;
  readonly htmlUrl?: string;
  readonly summary: string;
  readonly distilledLog?: string;
  /** With `--cmd`, the last lines of the command's output when the run passed. */
  readonly commandOutput?: string;
  readonly elapsedSeconds: number;
}

export interface BashExecutionOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface GhRpcRequest {
  readonly args: ReadonlyArray<string>;
  readonly repo: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly stdin?: string;
}

export interface GhRpcResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export function parseRepoFullName(fullName: string): RepoIdentifier | null {
  const trimmed = fullName.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  const parts = trimmed.split("/");

  if (parts.length !== 2) {
    return null;
  }

  const owner = parts[0]?.trim() ?? "";
  const name = parts[1]?.trim() ?? "";

  if (owner.length === 0 || name.length === 0) {
    return null;
  }

  return {
    owner,
    name,
    fullName: `${owner}/${name}`,
  };
}
