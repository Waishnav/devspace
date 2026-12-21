import { createDevSpaceAuthClient } from "@devspace/auth/client";
import type {
  RepoComputeConfig,
  RepoComputeConfigPatch,
  RepoSummary,
  WorkspaceDiffSummary,
  WorkspaceMetadata,
} from "@devspace/core";

export const MCP_BASE_URL =
  import.meta.env.VITE_MCP_URL ?? "http://localhost:7677";

export const authClient = createDevSpaceAuthClient(MCP_BASE_URL);

export interface WorkspaceRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly repoFullName: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly branchName: string;
  readonly task: string | null;
  readonly status: string;
  readonly dirtyFilesCount: number;
  readonly updatedAt: string;
}

export interface WorkspaceStatusResponse {
  readonly metadata: WorkspaceMetadata;
  readonly diff: WorkspaceDiffSummary;
}

export interface GitHubInstallationRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly installationId: number;
  readonly accountLogin: string;
  readonly accountType: string;
}

export interface GitHubInstallationsResponse {
  readonly installations: ReadonlyArray<GitHubInstallationRecord>;
  readonly installUrl: string | null;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly service: string;
  readonly version: string;
  readonly mode: string;
}

function buildHeaders(devToken: string): HeadersInit {
  if (devToken.trim().length > 0) {
    return { Authorization: `Bearer ${devToken.trim()}` };
  }

  return {};
}

export async function fetchHealth(): Promise<HealthResponse> {
  const response = await fetch(`${MCP_BASE_URL}/health`);

  // SAFETY: /health returns HealthResponse JSON from apps/mcp.
  return (await response.json()) as HealthResponse;
}

/** A repository merged with DevSpace's persisted settings, as GET /api/repos returns it. */
export interface RepoWithSettings extends RepoSummary {
  readonly supportsVerifyCommand: boolean;
  readonly settings: RepoComputeConfig;
}

export interface ReposResponse {
  readonly signedIn: boolean;
  readonly repos: ReadonlyArray<RepoWithSettings>;
  readonly canEditSettings: boolean;
  readonly warning?: string;
  readonly error?: string;
}

export interface VerifyRunRecord {
  readonly id: string;
  readonly target: string;
  readonly status: string;
  readonly commitSha: string;
  readonly shadowRef: string;
  readonly githubRunId: string | null;
  readonly htmlUrl: string | null;
  readonly summary: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    // SAFETY: apps/mcp error responses are { error: string }.
    const data = (await response.json()) as { readonly error?: string };

    return data.error ?? `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

export async function fetchRepos(devToken: string): Promise<ReposResponse> {
  const response = await fetch(`${MCP_BASE_URL}/api/repos`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (response.status === 401) {
    return { signedIn: false, repos: [], canEditSettings: false };
  }

  if (!response.ok) {
    return { signedIn: true, repos: [], canEditSettings: false, error: await readErrorMessage(response) };
  }

  // SAFETY: /api/repos returns { repos, canEditSettings, warning? }.
  const data = (await response.json()) as Omit<ReposResponse, "signedIn">;

  return { ...data, signedIn: true };
}

export async function updateRepoSettings(
  repo: Pick<RepoSummary, "owner" | "name">,
  patch: RepoComputeConfigPatch,
  devToken: string,
): Promise<RepoComputeConfig> {
  const response = await fetch(
    `${MCP_BASE_URL}/api/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/settings`,
    {
      method: "PATCH",
      credentials: "include",
      headers: { ...buildHeaders(devToken), "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  // SAFETY: PATCH /api/repos/:owner/:name/settings returns { fullName, settings }.
  const data = (await response.json()) as { readonly settings: RepoComputeConfig };

  return data.settings;
}

export async function deleteWorkspace(workspaceId: string, devToken: string): Promise<void> {
  const response = await fetch(`${MCP_BASE_URL}/api/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: "DELETE",
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
}

export async function fetchVerifyRuns(workspaceId: string, devToken: string): Promise<ReadonlyArray<VerifyRunRecord>> {
  const response = await fetch(`${MCP_BASE_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/verify-runs`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  // SAFETY: /api/workspaces/:id/verify-runs returns { runs: VerifyRunRecord[] }.
  const data = (await response.json()) as { readonly runs: ReadonlyArray<VerifyRunRecord> };

  return data.runs;
}

export async function fetchWorkspaces(devToken: string): Promise<ReadonlyArray<WorkspaceRecord>> {
  const response = await fetch(`${MCP_BASE_URL}/api/workspaces`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    return [];
  }

  // SAFETY: /api/workspaces returns { workspaces: WorkspaceRecord[] }.
  const data = (await response.json()) as { readonly workspaces?: ReadonlyArray<WorkspaceRecord> };

  return data.workspaces ?? [];
}

export async function fetchWorkspaceDiff(workspaceId: string, devToken: string): Promise<WorkspaceDiffSummary | null> {
  const response = await fetch(`${MCP_BASE_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/diff`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    return null;
  }

  // SAFETY: /api/workspaces/:id/diff returns WorkspaceDiffSummary JSON.
  return (await response.json()) as WorkspaceDiffSummary;
}

export async function fetchWorkspaceStatus(
  workspaceId: string,
  devToken: string,
): Promise<WorkspaceStatusResponse | null> {
  const response = await fetch(`${MCP_BASE_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/status`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    return null;
  }

  // SAFETY: /api/workspaces/:id/status returns WorkspaceStatusResponse JSON.
  return (await response.json()) as WorkspaceStatusResponse;
}

export async function fetchGitHubInstallations(devToken: string): Promise<GitHubInstallationsResponse> {
  const response = await fetch(`${MCP_BASE_URL}/api/github/installations`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    return { installations: [], installUrl: null };
  }

  // SAFETY: /api/github/installations returns GitHubInstallationsResponse JSON.
  return (await response.json()) as GitHubInstallationsResponse;
}

export async function submitOAuthConsent(params: {
  readonly accept: boolean;
  readonly scope?: string;
}): Promise<{ readonly url?: string; readonly error?: string }> {
  // Goes through the auth client on purpose: its oauth-provider plugin attaches the
  // signed OAuth query from the page URL, which the consent endpoint requires.
  const result = await authClient.oauth2.consent({
    accept: params.accept,
    scope: params.scope,
  });

  if (result.error) {
    return { error: result.error.message ?? `Consent request failed (${result.error.status})` };
  }

  // SAFETY: Better Auth /oauth2/consent returns the redirect target as `url` or `redirect_uri`.
  const data = result.data as { readonly url?: string; readonly redirect_uri?: string; readonly redirectURI?: string } | null;

  return { url: data?.url ?? data?.redirect_uri ?? data?.redirectURI };
}
