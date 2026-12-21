import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { createDb, member, organization, user, verifyRun, workspace } from "@devspace/db";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupShadowBranch } from "../src/shadow-branch.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

const ORG = "org_local_dev";
const USER = "user_local_dev";
const REPO = "acme/app";
const AUTH = { authorization: "Bearer dev-test-token-123" };
const VERIFY_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const db = createDb(env.DB);
let seq = 0;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const now = new Date();

  await db.insert(user).values({ id: USER, name: "dev", email: "dev@example.test", createdAt: now, updatedAt: now }).onConflictDoNothing();
  await db.insert(organization).values({ id: ORG, name: "dev", slug: "dev", createdAt: now }).onConflictDoNothing();
  await db.insert(member).values({ id: "mem_dev", organizationId: ORG, userId: USER, role: "owner", createdAt: now }).onConflictDoNothing();
});

async function seedWorkspace(withVerifyRun: boolean): Promise<string> {
  seq += 1;
  const workspaceId = `ws_shadow_${seq}`;
  const now = new Date();

  await db.insert(workspace).values({
    id: workspaceId,
    organizationId: ORG,
    userId: USER,
    repoFullName: REPO,
    baseRef: "main",
    baseSha: "1".repeat(40),
    branchName: `devspace/${workspaceId}`,
    createdAt: now,
    updatedAt: now,
  });

  if (withVerifyRun) {
    await db.insert(verifyRun).values({
      id: `vr_${workspaceId}`,
      workspaceId,
      organizationId: ORG,
      repoFullName: REPO,
      shadowRef: `devspace/${workspaceId}`,
      commitSha: VERIFY_SHA,
      createdAt: now,
      updatedAt: now,
    });
  }

  return workspaceId;
}

type BranchState = "absent" | "verify_head" | "other_head";

type Failure = "none" | "server_error" | "network";

/** A fake GitHub holding one branch; returns whether the branch still exists afterwards. */
function installFakeBranch(branch: BranchState, getRefFailure: Failure, deleteFailure: Failure | "already_gone") {
  const state = { exists: branch !== "absent", deleted: false };
  const realFetch = globalThis.fetch;

  const fail = (failure: Failure) => {
    if (failure === "network") {
      throw new TypeError("Network connection lost.");
    }

    return new Response(JSON.stringify({ message: "Server Error" }), { status: 502 });
  };

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);

    if (url.hostname !== "api.github.com") {
      return realFetch(input, init);
    }

    if (!url.pathname.startsWith(`/repos/${REPO}/git/ref`)) {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }

    if (request.method === "GET") {
      if (getRefFailure !== "none") {
        return fail(getRefFailure);
      }

      if (!state.exists) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }

      const sha = branch === "verify_head" ? VERIFY_SHA : OTHER_SHA;

      return new Response(JSON.stringify({ ref: "refs/heads/x", object: { sha, type: "commit" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (request.method === "DELETE") {
      if (deleteFailure === "already_gone") {
        state.exists = false;

        return new Response(JSON.stringify({ message: "Reference does not exist" }), { status: 422 });
      }

      if (deleteFailure !== "none") {
        return fail(deleteFailure);
      }

      state.exists = false;
      state.deleted = true;

      return new Response(null, { status: 204 });
    }

    return new Response(null, { status: 405 });
  });

  return { state, restore: () => spy.mockRestore() };
}

let restore: (() => void) | undefined;

afterEach(() => restore?.());

const branchState = fc.constantFrom<BranchState>("absent", "verify_head", "other_head");
const failure = fc.constantFrom<Failure>("none", "server_error", "network");
const deleteOutcome = fc.constantFrom<Failure | "already_gone">("none", "server_error", "network", "already_gone");

describe("shadow-branch cleanup", () => {
  it("deletes the branch only when its head is a verify commit, and never throws", async () => {
    await fc.assert(
      fc.asyncProperty(
        branchState,
        fc.boolean(),
        failure,
        deleteOutcome,
        async (branch, verified, getRefFailure, deleteFailure) => {
          restore?.();
          const fake = installFakeBranch(branch, getRefFailure, deleteFailure);
          restore = fake.restore;
          const workspaceId = await seedWorkspace(verified);

          await cleanupShadowBranch(env, {
            organizationId: ORG,
            workspaceId,
            repo: REPO,
            userId: USER,
            githubToken: "ghu_test",
            origin: "request",
          });

          const shouldDelete = verified && branch === "verify_head" && getRefFailure === "none" && deleteFailure === "none";

          expect(fake.state.deleted).toBe(shouldDelete);

          // Someone's work on a branch of the same name is never touched.
          if (branch === "other_head" || !verified) {
            expect(fake.state.exists).toBe(branch !== "absent");
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("deleting a workspace through the API succeeds whatever GitHub does with the branch", async () => {
    await fc.assert(
      fc.asyncProperty(branchState, failure, deleteOutcome, async (branch, getRefFailure, deleteFailure) => {
        restore?.();
        restore = installFakeBranch(branch, getRefFailure, deleteFailure).restore;
        const workspaceId = await seedWorkspace(true);
        const stub = env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId));

        const hydrated = await stub.hydrateFromSnapshot({
          operationId: `op_${workspaceId}`,
          workspaceId,
          organizationId: ORG,
          userId: USER,
          repo: REPO,
          baseRef: "main",
          baseSha: "1".repeat(40),
          skippedFilesCount: 0,
          files: [{ path: "README.md", content: "# app\n" }],
        });

        expect(hydrated.ok).toBe(true);

        const response = await exports.default.fetch(`http://mcp.test/api/workspaces/${workspaceId}`, {
          method: "DELETE",
          headers: AUTH,
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deleted: true });
        expect((await stub.getMetadata(ORG)).ok).toBe(false);
      }),
      { numRuns: 15 },
    );
  });
});
