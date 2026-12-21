import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { VIRTUAL_SETUP_SKILL_PATH } from "@devspace/core";
import { describe, expect, it } from "vitest";
import type { WorkspaceDO } from "../src/workspace-do.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

function getTestStub(orgId: string, workspaceId: string) {
  return env.WORKSPACE_DO.getByName(buildWorkspaceDoName(orgId, workspaceId));
}

async function seedSampleWorkspace(orgId: string, workspaceId: string, repo = "wyomlabs/devspace") {
  const stub = getTestStub(orgId, workspaceId);

  return stub.hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: orgId,
    userId: "user_test",
    repo,
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    skippedFilesCount: 0,
    files: [
      { path: "AGENTS.md", content: "# Agent Guide\nUse devspace verify.\n" },
      { path: ".github/workflows/devspace-verify.yml", content: "name: verify\non: workflow_dispatch\n" },
      { path: "src/hello.ts", content: "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n" },
      { path: "src/math.ts", content: "export const add = (a: number, b: number) => a + b;\n" },
      { path: "README.md", content: "# DevSpace\nEdge VFS.\n" },
    ],
  });
}

describe("WorkspaceDO cost-safety and primitives", () => {
  it("allocates zero SQLite tables on 404 for nonexistent workspaces", async () => {
    const stub = getTestStub("org_a", "ws_does_not_exist");

    const readRes = await stub.readFile({ organizationId: "org_a", path: "README.md" });
    expect(readRes.ok).toBe(false);

    if (!readRes.ok) {
      expect(readRes.status).toBe(404);
    }

    const diffRes = await stub.getDiff("org_a");
    expect(diffRes.ok).toBe(false);

    const tableCount = await runInDurableObject(stub, (_instance: WorkspaceDO, state) => {
      const rows = state.storage.sql
        .exec<{ readonly name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray();

      return rows.length;
    });

    expect(tableCount).toBe(0);
  });

  it("hydrates with zero mirrored base-file rows, enforces idempotency and tenant isolation, and survives eviction", async () => {
    const first = await seedSampleWorkspace("org_alpha", "ws_iso_1");
    expect(first.ok).toBe(true);

    if (!first.ok || first.needsApiHydration) {
      throw new Error("Expected hydrated snapshot");
    }

    expect(first.resumed).toBe(false);
    expect(first.hydratedFileCount).toBe(5);
    expect(first.metadata.setupState.hasDevspaceWorkflow).toBe(true);

    const stub = getTestStub("org_alpha", "ws_iso_1");

    const storageCheck = await runInDurableObject(stub, (_instance: WorkspaceDO, state) => {
      const baseTable = state.storage.sql
        .exec<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'devspace_base_files'",
        )
        .toArray();

      const dirtyCount = state.storage.sql
        .exec<{ readonly count: number }>("SELECT COUNT(*) as count FROM devspace_dirty_baselines")
        .one().count;

      return { hasLegacyBaseTable: baseTable.length > 0, dirtyCount };
    });

    expect(storageCheck.hasLegacyBaseTable).toBe(false);
    expect(storageCheck.dirtyCount).toBe(0);

    // Duplicate hydration is idempotent.
    const second = await seedSampleWorkspace("org_alpha", "ws_iso_1");
    expect(second.ok).toBe(true);

    if (second.ok && !second.needsApiHydration) {
      expect(second.resumed).toBe(true);
    }

    // Cross-org and cross-repo attempts are rejected cleanly.
    const wrongOrg = await stub.readFile({ organizationId: "org_beta", path: "README.md" });
    expect(wrongOrg.ok).toBe(false);

    if (!wrongOrg.ok) {
      expect(wrongOrg.status).toBe(403);
    }

    const wrongRepo = await seedSampleWorkspace("org_alpha", "ws_iso_1", "wyomlabs/other-repo");
    expect(wrongRepo.ok).toBe(false);

    if (!wrongRepo.ok) {
      expect(wrongRepo.status).toBe(409);
    }

    // State persists across DO eviction.
    await evictDurableObject(stub);
    const afterEvict = await stub.readFile({ organizationId: "org_alpha", path: "src/hello.ts" });
    expect(afterEvict.ok).toBe(true);

    if (afterEvict.ok) {
      expect(afterEvict.content).toContain("export function greet");
    }

    // Virtual setup skill remains readable.
    const skillRes = await stub.readFile({ organizationId: "org_alpha", path: VIRTUAL_SETUP_SKILL_PATH });
    expect(skillRes.ok).toBe(true);

    if (skillRes.ok) {
      expect(skillRes.content).toContain("DevSpace Setup Skill");
    }
  });

  it("tracks copy-on-write O(D) dirty baselines and clears reverted files automatically", async () => {
    await seedSampleWorkspace("org_cow", "ws_cow_1");
    const stub = getTestStub("org_cow", "ws_cow_1");

    const editRes = await stub.editFile({
      organizationId: "org_cow",
      path: "src/hello.ts",
      edits: [{ oldText: "Hello, ${name}", newText: "Hey, ${name}!" }],
    });

    expect(editRes.ok).toBe(true);

    const writeRes = await stub.writeFile({
      organizationId: "org_cow",
      path: "src/new.ts",
      content: "export const v = 2;\n",
    });

    expect(writeRes.ok).toBe(true);

    const dirtyRowsBeforeRevert = await runInDurableObject(stub, (_instance: WorkspaceDO, state) => {
      return state.storage.sql
        .exec<{ readonly count: number }>("SELECT COUNT(*) as count FROM devspace_dirty_baselines")
        .one().count;
    });

    expect(dirtyRowsBeforeRevert).toBe(2);

    const diffRes = await stub.getDiff("org_cow");
    expect(diffRes.ok).toBe(true);

    if (diffRes.ok) {
      expect(diffRes.diff.files.length).toBe(2);
      expect(diffRes.diff.unifiedDiff).toContain("Hey, ${name}!");
    }

    // Revert src/hello.ts back to its original content.
    await stub.editFile({
      organizationId: "org_cow",
      path: "src/hello.ts",
      edits: [{ oldText: "Hey, ${name}!", newText: "Hello, ${name}" }],
    });

    const afterRevert = await stub.getDiff("org_cow");
    expect(afterRevert.ok).toBe(true);

    if (afterRevert.ok) {
      expect(afterRevert.diff.files.map((file) => file.path)).toEqual(["src/new.ts"]);
    }

    const dirtyRowsAfterRevert = await runInDurableObject(stub, (_instance: WorkspaceDO, state) => {
      return state.storage.sql
        .exec<{ readonly count: number }>("SELECT COUNT(*) as count FROM devspace_dirty_baselines")
        .one().count;
    });

    expect(dirtyRowsAfterRevert).toBe(1);
  });

  it("uses native fs.grep for rg, avoids writes on read-only bash commands, and blocks DO verify polling", async () => {
    await seedSampleWorkspace("org_bash", "ws_bash_1");
    const stub = getTestStub("org_bash", "ws_bash_1");

    const beforeMeta = await stub.getMetadata("org_bash");
    expect(beforeMeta.ok).toBe(true);

    if (!beforeMeta.ok) {
      throw new Error("Expected metadata");
    }

    const initialUpdatedAt = beforeMeta.metadata.updatedAt;

    const rgRes = await stub.execBash({
      organizationId: "org_bash",
      command: "rg -t ts greet src",
    });

    expect(rgRes.ok).toBe(true);

    if (rgRes.ok) {
      expect(rgRes.exitCode).toBe(0);
      expect(rgRes.stdout).toContain("src/hello.ts:1:");
    }

    const rgFilesRes = await stub.execBash({
      organizationId: "org_bash",
      command: "rg --files src",
    });

    expect(rgFilesRes.ok).toBe(true);

    if (rgFilesRes.ok) {
      expect(rgFilesRes.exitCode).toBe(0);
      expect(rgFilesRes.stdout).toContain("src/hello.ts");
      expect(rgFilesRes.stdout).toContain("src/math.ts");
    }

    const redirectRes = await stub.execBash({
      organizationId: "org_bash",
      command: "pnpm test",
    });

    expect(redirectRes.ok).toBe(true);

    if (redirectRes.ok) {
      expect(redirectRes.exitCode).toBe(127);
      expect(redirectRes.stderr).toContain("devspace verify");
    }

    // Read-only bash commands must not write devspace_meta.
    const afterReadOnlyMeta = await stub.getMetadata("org_bash");
    expect(afterReadOnlyMeta.ok).toBe(true);

    if (afterReadOnlyMeta.ok) {
      expect(afterReadOnlyMeta.metadata.updatedAt).toBe(initialUpdatedAt);
    }

    // Verify inside compound bash refuses to sleep/poll inside the DO.
    const verifyInDo = await stub.execBash({
      organizationId: "org_bash",
      command: "devspace verify typecheck",
    });

    expect(verifyInDo.ok).toBe(true);

    if (verifyInDo.ok) {
      expect(verifyInDo.exitCode).toBe(1);
      expect(verifyInDo.stderr).toContain("standalone bash command");
    }

    // Mutating bash writes capture baselines and update diff.
    const mutateRes = await stub.execBash({
      organizationId: "org_bash",
      command: 'echo "export const z = 3;" > src/z.ts',
    });

    expect(mutateRes.ok).toBe(true);

    const diffRes = await stub.getDiff("org_bash");
    expect(diffRes.ok).toBe(true);

    if (diffRes.ok) {
      expect(diffRes.diff.files.map((file) => file.path)).toEqual(["src/z.ts"]);
    }
  });

  it("leaves alarms disabled in preview/default config and cleans up storage idempotently when an expiry alarm fires", async () => {
    await seedSampleWorkspace("org_ttl", "ws_ttl_1");
    const stub = getTestStub("org_ttl", "ws_ttl_1");

    // Preview/default env has AUTONOMOUS_JOBS_ENABLED="false", so zero alarms are scheduled.
    const previewAlarm = await runInDurableObject(stub, (_instance: WorkspaceDO, state) => {
      return state.storage.getAlarm();
    });

    expect(previewAlarm).toBeNull();

    // Simulate an expired workspace with a scheduled alarm, then trigger the alarm handler.
    await runInDurableObject(stub, async (_instance: WorkspaceDO, state) => {
      const row = state.storage.sql
        .exec<{ readonly value: string }>("SELECT value FROM devspace_meta WHERE key = 'metadata'")
        .one();

      // SAFETY: devspace_meta stores JSON-serialized WorkspaceMetadata.
      const parsed = JSON.parse(row.value) as Record<string, string>;
      parsed.expiresAt = new Date(Date.now() - 1000).toISOString();

      state.storage.sql.exec(
        "INSERT OR REPLACE INTO devspace_meta (key, value) VALUES ('metadata', ?)",
        JSON.stringify(parsed),
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    await evictDurableObject(stub);

    const ranFirst = await runDurableObjectAlarm(stub);
    expect(ranFirst).toBe(true);

    // Terminal state: alarm does not reschedule and storage is wiped.
    const ranSecond = await runDurableObjectAlarm(stub);
    expect(ranSecond).toBe(false);

    const readAfterExpiry = await stub.readFile({ organizationId: "org_ttl", path: "README.md" });
    expect(readAfterExpiry.ok).toBe(false);

    if (!readAfterExpiry.ok) {
      expect(readAfterExpiry.status).toBe(404);
    }
  });

  it("enforces auth on install-callback and constant-time dev token checks at the Worker boundary", async () => {
    const unauthInstall = await exports.default.fetch(
      "https://mcp.devspace.test/api/github/install-callback?installation_id=999&state=org_victim",
    );

    expect(unauthInstall.status).toBe(401);

    const wrongBearer = await exports.default.fetch("https://mcp.devspace.test/api/workspaces", {
      headers: { Authorization: "Bearer wrong-token" },
    });

    expect(wrongBearer.status).toBe(401);

    const okHealth = await exports.default.fetch("https://mcp.devspace.test/health");
    expect(okHealth.status).toBe(200);
  });

  it("enforces single-file byte ceilings and supports explicit destroy with cross-org protection", async () => {
    await seedSampleWorkspace("org_limits", "ws_limits_1");
    const stub = getTestStub("org_limits", "ws_limits_1");

    const oversized = await stub.writeFile({
      organizationId: "org_limits",
      path: "big.txt",
      content: "x".repeat(1024 * 1024 + 10),
    });

    expect(oversized.ok).toBe(false);

    if (!oversized.ok) {
      expect(oversized.status).toBe(413);
    }

    const forbiddenDestroy = await stub.destroy("org_other");
    expect(forbiddenDestroy.ok).toBe(false);

    if (!forbiddenDestroy.ok) {
      expect(forbiddenDestroy.status).toBe(403);
    }

    const destroyed = await stub.destroy("org_limits");
    expect(destroyed.ok).toBe(true);

    if (destroyed.ok) {
      expect(destroyed.deleted).toBe(true);
    }

    const afterDestroy = await stub.readFile({ organizationId: "org_limits", path: "README.md" });
    expect(afterDestroy.ok).toBe(false);

    if (!afterDestroy.ok) {
      expect(afterDestroy.status).toBe(404);
    }
  });
});
