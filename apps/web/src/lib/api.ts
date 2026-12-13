import { createDevSpaceAuthClient } from "@devspace/auth/client";
import type { RepoSummary, WorkspaceDiffSummary, WorkspaceMetadata } from "@devspace/core";

export const MCP_BASE_URL =
  import.meta.env.VITE_MCP_URL ?? "http://localhost:8787";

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

export async function fetchRepos(devToken: string): Promise<ReadonlyArray<RepoSummary>> {
  const response = await fetch(`${MCP_BASE_URL}/api/repos`, {
    credentials: "include",
    headers: buildHeaders(devToken),
  });

  if (!response.ok) {
    return [];
  }

  // SAFETY: /api/repos returns { repos: RepoSummary[] }.
  const data = (await response.json()) as { readonly repos?: ReadonlyArray<RepoSummary> };

  return data.repos ?? [];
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
  const response = await fetch(`${MCP_BASE_URL}/api/auth/oauth2/consent${window.location.search}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      accept: params.accept,
      scope: params.scope,
    }),
  });

  // SAFETY: Better Auth /api/auth/oauth2/consent returns { url } or { error/message }.
  const data = (await response.json()) as {
    readonly url?: string;
    readonly redirectURI?: string;
    readonly message?: string;
    readonly error?: string;
  };

  if (!response.ok) {
    return { error: data.message ?? data.error ?? `Consent request failed (${response.status})` };
  }

  return { url: data.url ?? data.redirectURI };
}
