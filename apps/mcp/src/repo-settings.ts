import {
  DEFAULT_REPO_COMPUTE_CONFIG,
  RepoComputeConfigPatch,
  canEditRepoComputeSettings,
  type AuthenticatedPrincipal,
  type OrganizationKind,
  type RepoComputeConfig,
  type RepoSetupState,
  type RepoSummary,
} from "@devspace/core";
import { organization, repo, verifyRun, workspace, type DevSpaceDb } from "@devspace/db";
import { and, desc, eq, inArray } from "drizzle-orm";

type RepoRow = typeof repo.$inferSelect;

/** A repository as the dashboard lists it: GitHub's summary merged with DevSpace's persisted row. */
export interface RepoWithSettings extends RepoSummary {
  /** Learned when a workspace on this repo is opened; false until then. */
  readonly hasDevspaceWorkflow: boolean;
  readonly supportsVerifyCommand: boolean;
  readonly settings: RepoComputeConfig;
}

export interface RepoSettingsView {
  readonly fullName: string;
  readonly settings: RepoComputeConfig;
}

export type PatchRepoSettingsResult =
  | { readonly ok: true; readonly repo: RepoSettingsView }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404;
      readonly error: string;
      readonly issues?: ReadonlyArray<{ readonly path: string; readonly message: string }>;
    };

/** Repository rows are keyed by organization and lowercased full name. */
export function repoKey(fullName: string): string {
  return fullName.trim().toLowerCase();
}

function settingsFromRow(row: RepoRow | undefined): RepoComputeConfig {
  if (!row) {
    return DEFAULT_REPO_COMPUTE_CONFIG;
  }

  return {
    computeMode: row.computeMode,
    allowVerifyCommand: row.allowVerifyCommand,
    codespaceMachine: row.codespaceMachine,
    codespaceIdleMinutes: row.codespaceIdleMinutes,
    codespaceRetentionDays: row.codespaceRetentionDays,
    codespaceDailyHoursCap: row.codespaceDailyHoursCap,
  };
}

function newRepoId(): string {
  return `repo_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export async function getOrganizationKind(db: DevSpaceDb, organizationId: string): Promise<OrganizationKind> {
  const rows = await db
    .select({ metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);

  try {
    // SAFETY: organization metadata is JSON written by our own sign-up hook or Better Auth.
    const metadata = JSON.parse(rows[0]?.metadata ?? "null") as { readonly personal?: unknown } | null;

    return metadata?.personal === true ? "personal" : "team";
  } catch {
    return "team";
  }
}

export async function listReposWithSettings(
  db: DevSpaceDb,
  organizationId: string,
  summaries: ReadonlyArray<RepoSummary>,
): Promise<ReadonlyArray<RepoWithSettings>> {
  const keys = [...new Set(summaries.map((summary) => repoKey(summary.fullName)))];

  // D1 caps bound parameters per statement at 100; listRepos returns at most 100 repositories.
  const rows =
    keys.length === 0
      ? []
      : await db
          .select()
          .from(repo)
          .where(and(eq(repo.organizationId, organizationId), inArray(repo.fullName, keys)));

  const byKey = new Map(rows.map((row) => [row.fullName, row]));

  return summaries.map((summary) => {
    const row = byKey.get(repoKey(summary.fullName));

    return {
      ...summary,
      hasDevspaceWorkflow: row?.hasDevspaceWorkflow ?? false,
      supportsVerifyCommand: row?.supportsVerifyCommand ?? false,
      settings: settingsFromRow(row),
    };
  });
}

export async function getRepoSettings(
  db: DevSpaceDb,
  organizationId: string,
  fullName: string,
): Promise<RepoComputeConfig> {
  const rows = await db
    .select()
    .from(repo)
    .where(and(eq(repo.organizationId, organizationId), eq(repo.fullName, repoKey(fullName))))
    .limit(1);

  return settingsFromRow(rows[0]);
}

/**
 * Applies a settings change for the caller's organization. Checks run cheapest first: role, then
 * input, then `isVisible` (a GitHub lookup in production), so a refused request writes nothing.
 */
export async function patchRepoSettings(
  db: DevSpaceDb,
  input: {
    readonly principal: Pick<AuthenticatedPrincipal, "organizationId" | "role">;
    readonly fullName: string;
    readonly body: unknown;
    readonly isVisible: (fullName: string) => Promise<boolean>;
  },
): Promise<PatchRepoSettingsResult> {
  const { organizationId, role } = input.principal;
  const kind = await getOrganizationKind(db, organizationId);

  if (!canEditRepoComputeSettings(role, kind)) {
    return {
      ok: false,
      status: 403,
      error: "Only organization owners or admins can change repository settings.",
    };
  }

  const parsed = RepoComputeConfigPatch.safeParse(input.body);

  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: "Invalid repository settings.",
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    };
  }

  if (!(await input.isVisible(input.fullName))) {
    return { ok: false, status: 404, error: "Repository not found in your GitHub App installations." };
  }

  const key = repoKey(input.fullName);
  const now = new Date();

  await db
    .insert(repo)
    .values({ id: newRepoId(), organizationId, fullName: key, ...parsed.data, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [repo.organizationId, repo.fullName],
      set: { ...parsed.data, updatedAt: now },
    });

  return { ok: true, repo: { fullName: key, settings: await getRepoSettings(db, organizationId, key) } };
}

/** Persists what workspace hydration detected, leaving the user's settings untouched. */
export async function recordRepoSetupState(
  db: DevSpaceDb,
  organizationId: string,
  fullName: string,
  setupState: RepoSetupState,
): Promise<void> {
  const now = new Date();

  const detected = {
    hasDevspaceWorkflow: setupState.hasDevspaceWorkflow,
    supportsVerifyCommand: setupState.supportsVerifyCommand,
  };

  await db
    .insert(repo)
    .values({ id: newRepoId(), organizationId, fullName: repoKey(fullName), ...detected, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [repo.organizationId, repo.fullName],
      set: { ...detected, updatedAt: now },
    });
}

export interface VerifyRunView {
  readonly id: string;
  readonly target: string;
  readonly status: string;
  readonly commitSha: string;
  readonly shadowRef: string;
  readonly githubRunId: string | null;
  readonly htmlUrl: string | null;
  readonly summary: string | null;
  readonly distilledLog: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export async function listWorkspaceVerifyRuns(
  db: DevSpaceDb,
  organizationId: string,
  workspaceId: string,
  limit = 50,
): Promise<ReadonlyArray<VerifyRunView> | null> {
  const owned = await db
    .select({ id: workspace.id })
    .from(workspace)
    .where(and(eq(workspace.id, workspaceId), eq(workspace.organizationId, organizationId)))
    .limit(1);

  // Null means the workspace is not this organization's; expired workspaces keep their history.
  if (owned.length === 0) {
    return null;
  }

  const rows = await db
    .select()
    .from(verifyRun)
    .where(and(eq(verifyRun.workspaceId, workspaceId), eq(verifyRun.organizationId, organizationId)))
    .orderBy(desc(verifyRun.createdAt), desc(verifyRun.id))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    target: row.target,
    status: row.status,
    commitSha: row.commitSha,
    shadowRef: row.shadowRef,
    githubRunId: row.githubRunId,
    htmlUrl: row.htmlUrl,
    summary: row.summary,
    distilledLog: row.distilledLog,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}
