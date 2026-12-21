import { describe, expect, it } from "vitest";
import { FakeGitHub, FakeRunner, runnerStub, seedUser } from "./runner-fixtures.ts";

const REPO = "Waishnav/devspace-test-env";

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
});
