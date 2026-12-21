import { runInDurableObject } from "cloudflare:test";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoRunnerDO } from "../src/repo-runner-do.ts";
import { FakeGitHub, FakeRunner, runnerStub, seedUser } from "./runner-fixtures.ts";

const REPO = "Waishnav/devspace-test-env";
const OTHER_REPO = "Waishnav/other-repo";

let github: FakeGitHub;

beforeEach(() => {
  github = new FakeGitHub();
  github.install();
});

/** A runner DO the request never reached has no socket and no state. */
async function untouched(userId: string, repo: string): Promise<boolean> {
  return runInDurableObject(runnerStub(userId, repo), (_instance: RepoRunnerDO, state) => {
    const rows = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM runner_meta").one().n;

    return state.getWebSockets().length === 0 && rows === 0;
  });
}

async function createCodespace(appToken: string, repo: string): Promise<string> {
  const codespace = await Effect.runPromise(
    github.port().client(appToken).createRepoCodespace({ repo, ref: "main", machine: "basicLinux32gb", idleTimeoutMinutes: 15, retentionPeriodMinutes: 60 }),
  );

  return codespace.name;
}

describe("runner authentication at /api/runner/ws", () => {
  it("lets a runner in only with its own Codespace's token and name, keyed to that user and repository", async () => {
    const alice = await seedUser(github, "user_alice", 201);
    const bob = await seedUser(github, "user_bob", 202);
    const aliceCs = await createCodespace(alice.appToken, REPO);
    const bobCs = await createCodespace(bob.appToken, REPO);
    const aliceOther = await createCodespace(alice.appToken, OTHER_REPO);

    const cases: Array<{ name: string; token: string; codespaceName: string; status: number }> = [
      { name: "unknown token", token: "ghs_not_a_real_token", codespaceName: aliceCs, status: 401 },
      { name: "empty token", token: "", codespaceName: aliceCs, status: 401 },
      { name: "token of a different user", token: bob.codespaceToken, codespaceName: aliceCs, status: 403 },
      { name: "a Codespace the user does not own", token: alice.codespaceToken, codespaceName: bobCs, status: 403 },
      { name: "a Codespace that does not exist", token: alice.codespaceToken, codespaceName: "cs-nope", status: 403 },
      { name: "a malformed Codespace name", token: alice.codespaceToken, codespaceName: "../../etc", status: 400 },
    ];

    for (const testCase of cases) {
      const runner = new FakeRunner(testCase.codespaceName, REPO, testCase.token);
      expect(await runner.connect({ token: testCase.token }), testCase.name).toBe(testCase.status);
    }

    // None of those reached any runner object.
    for (const [userId, repo] of [
      [alice.userId, REPO],
      [bob.userId, REPO],
      [alice.userId, OTHER_REPO],
    ] as const) {
      expect(await untouched(userId, repo), `${userId} ${repo}`).toBe(true);
    }

    // A GitHub user with no DevSpace account is refused too.
    github.tokens.set("ghs_stranger", 999);
    expect(await new FakeRunner(aliceCs, REPO, "ghs_stranger").connect()).toBe(403);

    // The real runner reaches exactly its own (user, repo) object, whatever repository its hello claims.
    expect(await new FakeRunner(aliceOther, OTHER_REPO, alice.codespaceToken).connect()).toBe(101);
    expect(await untouched(alice.userId, REPO)).toBe(true);
    expect(await untouched(alice.userId, OTHER_REPO)).toBe(false);

    const status = await runnerStub(alice.userId, OTHER_REPO).getRunnerStatus();
    expect(status.codespaceName).toBe(aliceOther);
  });

  it("drops a connection whose hello names a different Codespace or repository", async () => {
    const carol = await seedUser(github, "user_carol", 203);
    const carolCs = await createCodespace(carol.appToken, REPO);
    const liar = new FakeRunner(carolCs, OTHER_REPO, carol.codespaceToken);

    expect(await liar.connect()).toBe(101);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = await runnerStub(carol.userId, REPO).getRunnerStatus();

    expect(status.connected).toBe(false);
  });
});
