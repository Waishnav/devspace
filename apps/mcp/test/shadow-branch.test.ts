import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { DEVSPACE_VERIFY_WORKFLOW_TEMPLATE, verifyShadowRefFor, type AuthenticatedPrincipal } from "@devspace/core";
import { createDb, member, organization, user, workspace } from "@devspace/db";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { tryExecuteWorkerCommand } from "../src/worker-commands.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

const ORG = "org_local_dev";
const USER = "user_local_dev";
const REPO = "acme/app";
const BASE_SHA = "1".repeat(40);
const FIRST_RUN_ID = 4242;
const db = createDb(env.DB);
let seq = 0;

const principal: AuthenticatedPrincipal = {
  userId: USER,
  organizationId: ORG,
  role: "owner",
  githubLogin: "local-dev",
  githubToken: "ghu_test",
};

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const now = new Date();

  await db.insert(user).values({ id: USER, name: "dev", email: "dev@example.test", createdAt: now, updatedAt: now }).onConflictDoNothing();
  await db.insert(organization).values({ id: ORG, name: "dev", slug: "dev", createdAt: now }).onConflictDoNothing();
  await db.insert(member).values({ id: "mem_dev", organizationId: ORG, userId: USER, role: "owner", createdAt: now }).onConflictDoNothing();
});

/** Opens a workspace with the verify workflow, as `open_workspace` would leave it. */
async function openWorkspace() {
  seq += 1;
  const workspaceId = `ws_shadow_${seq}`;
  const now = new Date();

  await db.insert(workspace).values({
    id: workspaceId,
    organizationId: ORG,
    userId: USER,
    repoFullName: REPO,
    baseRef: "main",
    baseSha: BASE_SHA,
    branchName: `devspace/${workspaceId}`,
    createdAt: now,
    updatedAt: now,
  });

  const stub = env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId));

  const hydrated = await stub.hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: USER,
    repo: REPO,
    baseRef: "main",
    baseSha: BASE_SHA,
    skippedFilesCount: 0,
    files: [
      { path: "README.md", content: "# app\n" },
      { path: ".github/workflows/devspace-verify.yml", content: DEVSPACE_VERIFY_WORKFLOW_TEMPLATE },
    ],
  });

  expect(hydrated.ok).toBe(true);

  return { workspaceId, stub };
}

type Failure = "none" | "server_error" | "network";

/**
 * A fake GitHub repository: a ref store plus the Git Data, dispatch and run endpoints verify uses,
 * answering ref writes with GitHub's own 422s. `deleteFailure` makes every ref deletion fail that
 * way; `maxDelayMs` delays each answer a random few milliseconds so concurrent calls interleave.
 */
function installFakeGitHub(deleteFailure: Failure = "none", maxDelayMs = 0) {
  const refs = new Map<string, string>();
  const commits = new Set<string>();
  const dispatched: number[] = [];
  let nextSha = 0;
  const realFetch = globalThis.fetch;
  const newSha = () => (nextSha++).toString(16).padStart(40, "f");

  const json = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "application/json" } });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);

    if (url.hostname !== "api.github.com") {
      return realFetch(input, init);
    }

    await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * maxDelayMs)));
    const path = decodeURIComponent(url.pathname.replace(`/repos/${REPO}`, ""));
    const refPath = /^\/git\/refs\/heads\/(.+)$/.exec(path)?.[1];

    if (request.method === "GET" && path.startsWith("/git/commits/")) {
      return json(JSON.stringify({ sha: path.slice(13), tree: { sha: "tree0" } }));
    }

    if (request.method === "POST" && (path === "/git/blobs" || path === "/git/trees")) {
      return json(JSON.stringify({ sha: newSha() }), 201);
    }

    if (request.method === "POST" && path === "/git/commits") {
      const sha = newSha();
      commits.add(sha);

      return json(JSON.stringify({ sha }), 201);
    }

    if (request.method === "PATCH" && refPath) {
      if (!refs.has(refPath)) {
        return json(JSON.stringify({ message: "Reference does not exist" }), 422);
      }

      // SAFETY: the client sends { sha, force } as JSON.
      refs.set(refPath, (JSON.parse(await request.text()) as { readonly sha: string }).sha);

      return json(JSON.stringify({}));
    }

    if (request.method === "POST" && path === "/git/refs") {
      // SAFETY: the client sends { ref, sha } as JSON.
      const body = JSON.parse(await request.text()) as { readonly ref: string; readonly sha: string };
      const branch = body.ref.replace(/^refs\/heads\//, "");

      if (refs.has(branch)) {
        return json(JSON.stringify({ message: "Reference already exists" }), 422);
      }

      refs.set(branch, body.sha);

      return json(JSON.stringify({}), 201);
    }

    if (request.method === "DELETE" && refPath) {
      if (deleteFailure === "network") {
        throw new TypeError("Network connection lost.");
      }

      if (deleteFailure === "server_error") {
        return json(JSON.stringify({ message: "Server Error" }), 502);
      }

      return refs.delete(refPath) ? new Response(null, { status: 204 }) : json(JSON.stringify({ message: "Reference does not exist" }), 422);
    }

    if (request.method === "POST" && path === "/actions/workflows/devspace-verify.yml/dispatches") {
      const runId = FIRST_RUN_ID + dispatched.length;
      dispatched.push(runId);

      return json(JSON.stringify({ workflow_run_id: runId }));
    }

    const runId = Number(/^\/actions\/runs\/(\d+)$/.exec(path)?.[1]);

    if (dispatched.includes(runId)) {
      return json(
        JSON.stringify({ id: runId, status: "queued", conclusion: null, head_branch: "x", head_sha: "x", html_url: "https://x" }),
      );
    }

    return json(JSON.stringify({ message: "Not Found" }), 404);
  });

  return {
    refs,
    commits,
    dispatched,
    /** An agent's `git push` of new work to a branch. */
    agentPush: (branch: string) => {
      const sha = newSha();
      refs.set(branch, sha);

      return sha;
    },
    restore: () => spy.mockRestore(),
  };
}

async function deleteThroughApi(workspaceId: string): Promise<Response> {
  const ctx = createExecutionContext();

  const response = await worker.fetch(
    new Request(`http://mcp.test/api/workspaces/${workspaceId}`, {
      method: "DELETE",
      headers: { authorization: "Bearer dev-test-token-123" },
    }),
    env,
    ctx,
  );

  // Shadow-branch cleanup runs in waitUntil, after the response.
  await waitOnExecutionContext(ctx);

  return response;
}

let restore: (() => void) | undefined;

afterEach(() => restore?.());

type Op = { readonly kind: "agent_push" } | { readonly kind: "edit"; readonly content: string } | { readonly kind: "verify" };

const op = fc.oneof(
  fc.constant<Op>({ kind: "agent_push" }),
  fc.record({ kind: fc.constant("edit" as const), content: fc.string({ maxLength: 20 }) }),
  fc.constant<Op>({ kind: "verify" }),
);

describe("verify's shadow branch and the workspace's working branch", () => {
  it("for any pushes, verifies and a delete, the working branch holds only the agent's pushes and no shadow branch remains", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 6 }), async (ops) => {
        restore?.();
        const github = installFakeGitHub();
        restore = github.restore;
        const { workspaceId, stub } = await openWorkspace();
        const working = `devspace/${workspaceId}`;
        const shadow = verifyShadowRefFor(workspaceId);
        let agentHead: string | undefined;

        for (const step of ops) {
          if (step.kind === "agent_push") {
            agentHead = github.agentPush(working);
          } else if (step.kind === "edit") {
            expect((await stub.writeFile({ organizationId: ORG, path: "notes.md", content: step.content })).ok).toBe(true);
          } else {
            const output = await tryExecuteWorkerCommand({
              // Many verifies across runs; the daily quota is not what this law is about.
              env: { ...env, MAX_VERIFY_RUNS_PER_ORG_PER_DAY: "1000000" },
              principal,
              workspaceId,
              stub,
              command: "devspace verify --wait 0",
              operationId: `op_${workspaceId}`,
            });

            expect(output?.stdout).toContain(`ref=${shadow}`);
            expect(github.refs.has(shadow)).toBe(true);
          }

          expect(github.refs.get(working)).toBe(agentHead);
        }

        const response = await deleteThroughApi(workspaceId);

        expect(response.status).toBe(200);
        expect(github.refs.has(shadow)).toBe(false);
        expect(github.refs.get(working)).toBe(agentHead);
      }),
      { numRuns: 25 },
    );
  });

  it("concurrent verifies of one workspace each dispatch their own run, and the shadow ref ends at a pushed commit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.boolean(), async (count, existing) => {
        restore?.();
        const github = installFakeGitHub("none", 15);
        restore = github.restore;
        const { workspaceId, stub } = await openWorkspace();
        const shadow = verifyShadowRefFor(workspaceId);

        // A verify that already ran leaves the shadow ref behind; a first verify finds none.
        if (existing) {
          github.refs.set(shadow, "e".repeat(40));
        }

        const outputs = await Promise.all(
          Array.from({ length: count }, (_, i) =>
            tryExecuteWorkerCommand({
              env: { ...env, MAX_VERIFY_RUNS_PER_ORG_PER_DAY: "1000000" },
              principal,
              workspaceId,
              stub,
              command: "devspace verify --wait 0",
              operationId: `op_${workspaceId}_${i}`,
            }),
          ),
        );

        const runIds = outputs.map((output) => /\| run=(\d+)/.exec(output?.stdout ?? "")?.[1]);

        for (const [i, output] of outputs.entries()) {
          expect(runIds[i], `verify ${i}: ${output?.stderr}`).toBeDefined();
        }

        expect(new Set(runIds).size).toBe(count);
        expect(github.commits.has(github.refs.get(shadow) ?? "")).toBe(true);
      }),
      { numRuns: 20 },
    );
  });

  it("deleting a workspace through the API succeeds whatever GitHub does with the shadow branch", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<Failure>("none", "server_error", "network"), fc.boolean(), async (deleteFailure, verified) => {
        restore?.();
        const github = installFakeGitHub(deleteFailure);
        restore = github.restore;
        const { workspaceId, stub } = await openWorkspace();

        if (verified) {
          github.refs.set(verifyShadowRefFor(workspaceId), "a".repeat(40));
        }

        const response = await deleteThroughApi(workspaceId);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ deleted: true });
        expect((await stub.getMetadata(ORG)).ok).toBe(false);
      }),
      { numRuns: 12 },
    );
  });
});
