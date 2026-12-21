import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { FakeGitHub, FakeRunner, runnerStub, seedUser } from "./runner-fixtures.ts";

const REPO = "Waishnav/devspace-test-env";

/** The fields of GitHub's installation listings that listRepos reads. */
interface InstallationListing {
  readonly total_count: number;
  readonly installations?: ReadonlyArray<{ readonly id: number }>;
  readonly repositories?: ReadonlyArray<{
    readonly full_name: string;
    readonly name: string;
    readonly owner: { readonly login: string };
    readonly private: boolean;
    readonly default_branch: string;
  }>;
}

type SettingsBody = Readonly<Record<string, string>>;

// This project runs with CODESPACES_ENABLED="false": the kill switch.
describe("Codespace kill switch", () => {
  it("creates, starts and connects nothing", async () => {
    const github = new FakeGitHub();
    github.install();
    const user = await seedUser(github, "user_killed", 401);
    const stub = runnerStub(user.userId, REPO);
    const input = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" };

    const results = await Promise.all([stub.ensureStarted(input), stub.ensureStarted(input), stub.rebuild({ ...input })]);

    for (const result of results) {
      expect(!result.ok && result.status).toBe(503);
    }

    expect(github.live()).toHaveLength(0);
    expect(await new FakeRunner("cs-any", REPO, user.codespaceToken).connect()).toBe(503);
    expect((await stub.getRunnerStatus()).codespaceName).toBeNull();
  });

  it("the dashboard's Start and Rebuild refuse before anything on GitHub changes", async () => {
    const github = new FakeGitHub();
    github.install();
    // The dev principal (vitest.config.ts) is user_local_dev with this GitHub token.
    await seedUser(github, "user_local_dev", 4242);
    github.tokens.set("ghu_test_token", 4242);
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES ('org_local_dev', 'dev', 'dev', 1)").run();

    // api.github.com lists REPO through one installation; anything else is recorded and refused.
    const realFetch = globalThis.fetch;
    const otherRequests: string[] = [];

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);

      if (url.hostname !== "api.github.com") {
        return realFetch(input, init);
      }

      const json = (body: InstallationListing) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

      if (request.method === "GET" && url.pathname === "/user/installations") {
        return json({ total_count: 1, installations: [{ id: 1 }] });
      }

      if (request.method === "GET" && url.pathname === "/user/installations/1/repositories") {
        return json({ total_count: 1, repositories: [{ full_name: REPO, name: "devspace-test-env", owner: { login: "Waishnav" }, private: true, default_branch: "main" }] });
      }

      otherRequests.push(`${request.method} ${url.pathname}`);

      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    });

    const api = (method: string, path: string, body?: SettingsBody) =>
      exports.default.fetch(`https://mcp.devspace.test${path}`, {
        method,
        headers: { Authorization: "Bearer dev-test-token-123", "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });

    try {
      expect((await api("PATCH", `/api/repos/${REPO}/settings`, { computeMode: "codespace" })).status).toBe(200);

      for (const action of ["start", "rebuild"]) {
        const response = await api("POST", `/api/repos/${REPO}/codespace/${action}`);
        expect(response.status, action).toBe(503);
      }

      // No bootstrap branch, no Codespace: only the installation listing was read.
      expect(otherRequests).toEqual([]);
      expect(github.live()).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
