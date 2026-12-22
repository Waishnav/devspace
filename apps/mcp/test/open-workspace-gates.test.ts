import { env, exports } from "cloudflare:workers";
import { MAX_WORKSPACES_PER_ORG } from "@devspace/core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";
import { migrateD1 } from "./runner-fixtures.ts";

// The dev-token principal (see resolvePrincipal).
const ORG = "org_local_dev";
const USER = "user_local_dev";
const DEV_TOKEN = "dev-test-token-123";
const NOT_INSTALLED = "wyomlabs/not-installed";
const QUOTA_ORG_REPO = "wyomlabs/quota-check";

let rpcId = 0;

async function open(args: Readonly<Record<string, string>>): Promise<{ text: string; isError: boolean }> {
  rpcId += 1;

  const response = await exports.default.fetch("https://mcp.devspace.test/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${DEV_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: "open_workspace", arguments: args } }),
  });

  // SAFETY: the stateless MCP server answers a tools/call with a JSON-RPC result.
  const body = (await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };

  return { text: body.result.content.map((part) => part.text).join("\n"), isError: body.result.isError === true };
}

async function exists(workspaceId: string): Promise<boolean> {
  return (await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).getMetadata(ORG)).ok;
}

const validId = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,20}$/).map((id) => `t${id}`);

beforeAll(async () => {
  await migrateD1();
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, 'dev', 'dev', 1)").bind(ORG).run();
  await env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, 'dev', 'dev@example.test', 1, 1, 1)").bind(USER).run();

  // GitHub: the user's app is installed nowhere; anything else GitHub would answer is unavailable.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);

    if (url.pathname === "/user/installations") {
      return new Response(JSON.stringify({ total_count: 0, installations: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }

    return new Response(JSON.stringify({ message: "unavailable in this test" }), { status: 503, headers: { "content-type": "application/json" } });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

/**
 * Laws for open_workspace: whenever it would create a workspace, however the workspace is named
 * (no id, or an id the caller made up), the installation gate and the organization's workspace
 * quota apply, and a refused call creates nothing; a workspace id outside the protocol's format is
 * refused at the tool boundary.
 */
describe("open_workspace gates", () => {
  it("refuses a repository the app is not installed on, with or without a caller-chosen id", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(validId, { nil: undefined }), async (workspaceId) => {
        const result = await open(workspaceId === undefined ? { repo: NOT_INSTALLED } : { repo: NOT_INSTALLED, workspace_id: workspaceId });

        expect(result.isError, result.text).toBe(true);
        expect(result.text).toContain("not installed");

        if (workspaceId !== undefined) {
          expect(await exists(workspaceId)).toBe(false);
        }
      }),
      { numRuns: 10 },
    );
  });

  it("refuses an id outside the workspace id format before anything is created", async () => {
    const invalid = fc.oneof(
      fc.constantFrom("../escape", "a b", "-leading", "_leading", "ws/1", "é", "x".repeat(129), "ws:1", ""),
      fc.string({ minLength: 1, maxLength: 12 }).filter((id) => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)),
    );

    await fc.assert(
      fc.asyncProperty(invalid, async (workspaceId) => {
        const result = await open({ repo: NOT_INSTALLED, workspace_id: workspaceId });

        expect(result.isError, result.text).toBe(true);
        expect(result.text).not.toContain("not installed");

        if (workspaceId.length > 0) {
          expect(await exists(workspaceId)).toBe(false);
        }
      }),
      { numRuns: 15 },
    );
  });

  it("applies the workspace quota to a caller-chosen id, and still resumes an existing workspace", async () => {
    const existing = "ws_gate_existing";

    const seeded = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, existing)).hydrateFromSnapshot({
      operationId: "op_gate",
      workspaceId: existing,
      organizationId: ORG,
      userId: USER,
      repo: QUOTA_ORG_REPO,
      baseRef: "main",
      baseSha: "1111111111111111111111111111111111111111",
      skippedFilesCount: 0,
      files: [{ path: "README.md", content: "# gate\n" }],
    });

    expect(seeded.ok).toBe(true);

    for (let index = 0; index < MAX_WORKSPACES_PER_ORG; index += 1) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO workspace (id, organization_id, user_id, repo_full_name, base_ref, base_sha, branch_name, status, dirty_files_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'main', 'x', 'b', 'active', 0, 1, 1)",
      )
        .bind(`ws_quota_${index}`, ORG, USER, QUOTA_ORG_REPO)
        .run();
    }

    await fc.assert(
      fc.asyncProperty(fc.option(validId, { nil: undefined }), async (workspaceId) => {
        const result = await open(workspaceId === undefined ? { repo: QUOTA_ORG_REPO } : { repo: QUOTA_ORG_REPO, workspace_id: workspaceId });

        expect(result.isError, result.text).toBe(true);
        expect(result.text).toContain("Active workspace limit reached");

        if (workspaceId !== undefined) {
          expect(await exists(workspaceId)).toBe(false);
        }
      }),
      { numRuns: 10 },
    );

    const resumed = await open({ repo: QUOTA_ORG_REPO, workspace_id: existing });
    expect(resumed.isError, resumed.text).toBe(false);
    expect(resumed.text).toContain(`Resumed workspace ${existing}`);
  });
});
