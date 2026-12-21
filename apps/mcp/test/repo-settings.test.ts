import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import {
  CODESPACE_MACHINES,
  COMPUTE_MODES,
  DEFAULT_REPO_COMPUTE_CONFIG,
  REPO_COMPUTE_BOUNDS,
  type OrgRole,
  type OrganizationKind,
  type RepoComputeConfig,
  type RepoSummary,
} from "@devspace/core";
import { createDb, member, organization, user, verifyRun, workspace } from "@devspace/db";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { stubGitHubRepos } from "./github-stub.ts";
import {
  getRepoSettings,
  listReposWithSettings,
  listWorkspaceVerifyRuns,
  patchRepoSettings,
  recordRepoSetupState,
  repoKey,
} from "../src/repo-settings.ts";

const db = createDb(env.DB);
const ROLES: ReadonlyArray<OrgRole> = ["owner", "admin", "member"];
const KINDS: ReadonlyArray<OrganizationKind> = ["personal", "team"];

let seq = 0;
const uniqueId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

async function seedOrg(kind: OrganizationKind, id = uniqueId("org")): Promise<string> {
  await db.insert(organization).values({
    id,
    name: id,
    slug: id,
    createdAt: new Date(),
    metadata: kind === "personal" ? JSON.stringify({ personal: true }) : null,
  });

  return id;
}

async function seedUser(id = uniqueId("user")): Promise<string> {
  const now = new Date();
  await db.insert(user).values({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now });

  return id;
}

function summary(fullName: string): RepoSummary {
  const [owner = "", name = ""] = fullName.split("/");

  return { fullName, owner, name, defaultBranch: "main", private: true, description: "", hasDevspaceWorkflow: false, updatedAt: "" };
}

const visibleOnly = (...names: string[]) => {
  const keys = new Set(names.map(repoKey));

  return async (fullName: string) => keys.has(repoKey(fullName));
};

const validPatch = fc.record(
  {
    computeMode: fc.constantFrom(...COMPUTE_MODES),
    allowVerifyCommand: fc.boolean(),
    codespaceMachine: fc.constantFrom(...CODESPACE_MACHINES),
    codespaceIdleMinutes: fc.integer(REPO_COMPUTE_BOUNDS.codespaceIdleMinutes),
    codespaceRetentionDays: fc.integer(REPO_COMPUTE_BOUNDS.codespaceRetentionDays),
    codespaceDailyHoursCap: fc.integer(REPO_COMPUTE_BOUNDS.codespaceDailyHoursCap),
  },
  { requiredKeys: [] },
).filter((patch) => Object.keys(patch).length > 0);

const outOfBounds = (bounds: { readonly min: number; readonly max: number }) =>
  fc.oneof(
    fc.integer({ min: -1000, max: bounds.min - 1 }),
    fc.integer({ min: bounds.max + 1, max: 10_000 }),
    fc.double({ min: bounds.min, max: bounds.max, noInteger: true }),
  );

const computeModeNames = new Set<string>(COMPUTE_MODES);

const invalidBody: fc.Arbitrary<unknown> = fc.oneof(
  fc.record({ computeMode: fc.string().filter((s) => !computeModeNames.has(s)) }),
  fc.record({ codespaceMachine: fc.constantFrom("largePremiumLinux", "", "BASICLINUX32GB") }),
  fc.record({ codespaceIdleMinutes: outOfBounds(REPO_COMPUTE_BOUNDS.codespaceIdleMinutes) }),
  fc.record({ codespaceRetentionDays: outOfBounds(REPO_COMPUTE_BOUNDS.codespaceRetentionDays) }),
  fc.record({ codespaceDailyHoursCap: outOfBounds(REPO_COMPUTE_BOUNDS.codespaceDailyHoursCap) }),
  fc.record({ allowVerifyCommand: fc.constantFrom("true", 1, null) }),
  // Detected state and unknown keys are not user settings.
  fc.record({ supportsVerifyCommand: fc.boolean() }),
  fc.record({ hasDevspaceWorkflow: fc.boolean() }),
  fc.constantFrom({}, null, [], "ci", 42),
);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("migration 0003_compute_modes", () => {
  it("applies on top of 0001 and 0002, keeping existing rows and giving them default settings", async () => {
    const [first, second, ...rest] = env.TEST_MIGRATIONS;
    expect(first?.name).toMatch(/^0001_/);
    expect(second?.name).toMatch(/^0002_/);
    expect(rest.map((m) => m.name)).toContain("0003_compute_modes.sql");

    await applyD1Migrations(env.MIGRATION_DB, [first!, second!]);
    await env.MIGRATION_DB.batch([
      env.MIGRATION_DB.prepare(
        "INSERT INTO organization (id, name, slug, created_at) VALUES ('org_m', 'm', 'm', 1)",
      ),
      env.MIGRATION_DB.prepare(
        "INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('user_m', 'm', 'm@x', 1, 1)",
      ),
      env.MIGRATION_DB.prepare(
        `INSERT INTO repo (id, organization_id, installation_id, full_name, default_branch, enabled, has_devspace_workflow, created_at, updated_at)
         VALUES ('repo_m', 'org_m', 77, 'acme/app', 'trunk', 0, 1, 10, 20)`,
      ),
    ]);

    await applyD1Migrations(env.MIGRATION_DB, env.TEST_MIGRATIONS);

    const row = await env.MIGRATION_DB.prepare("SELECT * FROM repo WHERE id = 'repo_m'").first();
    expect(row).toEqual({
      id: "repo_m",
      organization_id: "org_m",
      installation_id: 77,
      full_name: "acme/app",
      default_branch: "trunk",
      enabled: 0,
      has_devspace_workflow: 1,
      created_at: 10,
      updated_at: 20,
      compute_mode: "ci",
      allow_verify_command: 1,
      supports_verify_command: 0,
      codespace_machine: "basicLinux32gb",
      codespace_idle_minutes: 5,
      codespace_retention_days: 7,
      codespace_daily_hours_cap: 8,
    });

    await env.MIGRATION_DB.prepare(
      "INSERT INTO repo_runner (id, organization_id, user_id, repo_full_name, created_at, updated_at) VALUES ('rr_1', 'org_m', 'user_m', 'acme/app', 1, 1)",
    ).run();
    const runner = await env.MIGRATION_DB.prepare("SELECT state, machine, seconds_used_today FROM repo_runner").first();
    expect(runner).toEqual({ state: "not_created", machine: "basicLinux32gb", seconds_used_today: 0 });

    await expect(
      env.MIGRATION_DB.prepare("UPDATE repo_runner SET state = 'hibernating' WHERE id = 'rr_1'").run(),
    ).rejects.toThrow();
    await expect(
      env.MIGRATION_DB.prepare(
        "INSERT INTO repo (id, organization_id, full_name, created_at, updated_at) VALUES ('repo_dup', 'org_m', 'acme/app', 1, 1)",
      ).run(),
    ).rejects.toThrow();
  });
});

describe("repository compute settings", () => {
  it("round-trips: a permitted caller reads back exactly what it wrote, and rejected input changes nothing", async () => {
    const orgId = await seedOrg("personal");

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.oneof(validPatch.map((body) => ({ valid: true as const, body })), invalidBody.map((body) => ({ valid: false as const, body }))), {
          minLength: 1,
          maxLength: 6,
        }),
        async (steps) => {
          const fullName = `Acme/${uniqueId("repo")}`;
          let model: RepoComputeConfig = DEFAULT_REPO_COMPUTE_CONFIG;

          for (const step of steps) {
            const result = await patchRepoSettings(db, {
              principal: { organizationId: orgId, role: "member" },
              fullName,
              body: step.body,
              isVisible: visibleOnly(fullName),
            });

            if (step.valid) {
              model = Object.assign({}, model, step.body);
              expect(result).toEqual({ ok: true, repo: { fullName: repoKey(fullName), settings: model } });
            } else {
              expect(result.ok ? 200 : result.status).toBe(400);
            }

            expect(await getRepoSettings(db, orgId, fullName)).toEqual(model);
            const [listed] = await listReposWithSettings(db, orgId, [summary(fullName.toLowerCase())]);
            expect(listed?.settings).toEqual(model);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("role law: PATCH succeeds exactly for team owners and admins and for any member of a personal organization", async () => {
    for (const kind of KINDS) {
      for (const role of ROLES) {
        const orgId = await seedOrg(kind);
        const fullName = "acme/app";
        const allowed = kind === "personal" || role === "owner" || role === "admin";

        const result = await patchRepoSettings(db, {
          principal: { organizationId: orgId, role },
          fullName,
          body: { computeMode: "codespace", codespaceDailyHoursCap: 3 },
          isVisible: visibleOnly(fullName),
        });

        expect({ kind, role, ok: result.ok }).toEqual({ kind, role, ok: allowed });
        expect((await getRepoSettings(db, orgId, fullName)).computeMode).toBe(allowed ? "codespace" : "ci");

        if (!result.ok) {
          expect(result.status).toBe(403);
        }
      }
    }
  });

  it("refuses repositories outside the caller's installations without writing a row", async () => {
    const orgId = await seedOrg("team");

    const result = await patchRepoSettings(db, {
      principal: { organizationId: orgId, role: "owner" },
      fullName: "acme/hidden",
      body: { computeMode: "codespace" },
      isVisible: visibleOnly("acme/app"),
    });

    expect(result).toMatchObject({ ok: false, status: 404 });
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM repo WHERE organization_id = ?").bind(orgId).first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("tenant isolation: one organization's writes never reach another's row for the same repository", async () => {
    await fc.assert(
      fc.asyncProperty(validPatch, fc.boolean(), async (patch, workflow) => {
        const orgA = await seedOrg("team");
        const orgB = await seedOrg("team");
        const fullName = "acme/shared";

        await patchRepoSettings(db, {
          principal: { organizationId: orgA, role: "owner" },
          fullName,
          body: patch,
          isVisible: visibleOnly(fullName),
        });
        await recordRepoSetupState(db, orgA, fullName, {
          hasDevspaceWorkflow: workflow,
          supportsVerifyCommand: workflow,
          hasDevspaceDevcontainer: false,
          hasAgentsFile: false,
          workflowPaths: [],
          agentsFiles: [],
        });

        const [b] = await listReposWithSettings(db, orgB, [summary(fullName)]);
        expect(b).toMatchObject({
          hasDevspaceWorkflow: false,
          supportsVerifyCommand: false,
          settings: DEFAULT_REPO_COMPUTE_CONFIG,
        });
      }),
      { numRuns: 15 },
    );
  });

  it("detected setup state reflects what workspace hydration found, whatever the casing, and never resets settings", async () => {
    const orgId = await seedOrg("personal");
    const setup = { hasAgentsFile: false, hasDevspaceDevcontainer: false, workflowPaths: [], agentsFiles: [] };

    const [before] = await listReposWithSettings(db, orgId, [summary("Acme/App")]);
    expect(before?.hasDevspaceWorkflow).toBe(false);

    await patchRepoSettings(db, {
      principal: { organizationId: orgId, role: "owner" },
      fullName: "Acme/App",
      body: { allowVerifyCommand: false },
      isVisible: visibleOnly("acme/app"),
    });
    await recordRepoSetupState(db, orgId, "acme/APP", { ...setup, hasDevspaceWorkflow: true, supportsVerifyCommand: true });

    const [after] = await listReposWithSettings(db, orgId, [summary("Acme/App"), summary("acme/other")]);
    expect(after).toMatchObject({ fullName: "Acme/App", hasDevspaceWorkflow: true, supportsVerifyCommand: true });
    expect(after?.settings).toEqual({ ...DEFAULT_REPO_COMPUTE_CONFIG, allowVerifyCommand: false });

    await recordRepoSetupState(db, orgId, "Acme/App", { ...setup, hasDevspaceWorkflow: false, supportsVerifyCommand: false });
    const [removed] = await listReposWithSettings(db, orgId, [summary("Acme/App")]);
    expect(removed).toMatchObject({ hasDevspaceWorkflow: false, supportsVerifyCommand: false });
    expect(removed?.settings.allowVerifyCommand).toBe(false);
  });
});

describe("verify runs", () => {
  async function seedWorkspaceWithRuns(orgId: string, userId: string, runCount: number): Promise<string> {
    const workspaceId = uniqueId("ws");
    const now = new Date();

    await db.insert(workspace).values({
      id: workspaceId,
      organizationId: orgId,
      userId,
      repoFullName: "acme/app",
      baseRef: "main",
      baseSha: "1".repeat(40),
      branchName: `devspace/${workspaceId}`,
      status: "expired",
      createdAt: now,
      updatedAt: now,
    });

    for (let i = 0; i < runCount; i++) {
      // Timestamps are stored in seconds; space runs apart so order is unambiguous.
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, (i * 7919) % 600));
      await db.insert(verifyRun).values({
        id: `${workspaceId}_run_${i}`,
        workspaceId,
        organizationId: orgId,
        repoFullName: "acme/app",
        shadowRef: `devspace/${workspaceId}`,
        commitSha: "2".repeat(40),
        createdAt,
        updatedAt: createdAt,
      });
    }

    return workspaceId;
  }

  it("lists a workspace's runs newest first, and only to its own organization", async () => {
    const userId = await seedUser();
    const orgA = await seedOrg("team");
    const orgB = await seedOrg("team");
    const wsA = await seedWorkspaceWithRuns(orgA, userId, 5);

    const runs = await listWorkspaceVerifyRuns(db, orgA, wsA);
    expect(runs).toHaveLength(5);
    const times = runs!.map((run) => Date.parse(run.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));

    expect(await listWorkspaceVerifyRuns(db, orgB, wsA)).toBeNull();
  });

  it("serves the route scoped to the caller's organization", async () => {
    await seedUser("user_local_dev").catch(() => undefined);
    await seedOrg("team", "org_local_dev").catch(() => undefined);
    await db
      .insert(member)
      .values({ id: uniqueId("mem"), organizationId: "org_local_dev", userId: "user_local_dev", role: "owner", createdAt: new Date() });

    const own = await seedWorkspaceWithRuns("org_local_dev", "user_local_dev", 3);
    const foreign = await seedWorkspaceWithRuns(await seedOrg("team"), "user_local_dev", 2);

    const get = (id: string) =>
      exports.default.fetch(`http://mcp.test/api/workspaces/${id}/verify-runs`, {
        headers: { authorization: "Bearer dev-test-token-123" },
      });

    const ownRes = await get(own);
    expect(ownRes.status).toBe(200);
    const body = await ownRes.json<{ runs: ReadonlyArray<{ id: string }> }>();
    expect(body.runs.map((run) => run.id).sort()).toEqual([0, 1, 2].map((i) => `${own}_run_${i}`));

    const foreignRes = await get(foreign);
    expect(foreignRes.status).toBe(404);
  });

  it("PATCH route validates before touching GitHub and refuses a repository the caller cannot see", async () => {
    const patch = (body: string) =>
      exports.default.fetch("http://mcp.test/api/repos/acme/app/settings", {
        method: "PATCH",
        headers: { authorization: "Bearer dev-test-token-123", "content-type": "application/json" },
        body,
      });

    const invalid = await patch(JSON.stringify({ codespaceIdleMinutes: 0 }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ issues: [{ path: "codespaceIdleMinutes" }] });

    expect((await patch("not json")).status).toBe(400);

    // The caller's installations list other repositories only.
    const restore = stubGitHubRepos(["acme/other"]);

    try {
      expect((await patch(JSON.stringify({ computeMode: "codespace" }))).status).toBe(404);
    } finally {
      restore();
    }

    expect(await getRepoSettings(db, "org_local_dev", "acme/app")).toEqual(DEFAULT_REPO_COMPUTE_CONFIG);
  });
});
