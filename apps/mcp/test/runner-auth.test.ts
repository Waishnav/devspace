import { runInDurableObject } from "cloudflare:test";
import type { CodespaceState } from "@devspace/github";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoRunnerDO } from "../src/repo-runner-do.ts";
import { DEVSPACE_CODESPACE_DISPLAY_NAME } from "../src/repo-runner-rpc.ts";
import { FakeGitHub, FakeRunner, runnerStub, seedUser, waitConnected, type TestUser } from "./runner-fixtures.ts";

const REPO = "Waishnav/devspace-test-env";
const OTHER_REPO = "Waishnav/public-fork";
const DEVCONTAINER = ".devcontainer/devspace/devcontainer.json";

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

async function createCodespace(appToken: string, repo: string, displayName: string = DEVSPACE_CODESPACE_DISPLAY_NAME): Promise<string> {
  const codespace = await Effect.runPromise(
    github.port().client(appToken).createRepoCodespace({ repo, ref: "main", machine: "basicLinux32gb", idleTimeoutMinutes: 15, retentionPeriodMinutes: 60, displayName }),
  );

  github.setState(codespace.name, "Available");

  return codespace.name;
}

/** DevSpace starts the user's Codespace for the repository: the runner object records its name. */
async function startedByDevSpace(user: TestUser, repo: string): Promise<string> {
  const started = await runnerStub(user.userId, repo).ensureStarted({ operationId: "op", userId: user.userId, repo, githubToken: user.appToken, ref: "main", devcontainerPath: DEVCONTAINER });

  if (!started.ok) {
    throw new Error(started.error);
  }

  github.setState(started.codespaceName, "Available");

  return started.codespaceName;
}

/** A Codespace's GITHUB_TOKEN: it authenticates as its owner and reaches only its own repository. */
function codespaceToken(user: TestUser, repo: string, name: string): string {
  const token = `ghs_${name}`;
  github.tokens.set(token, user.githubId);
  github.tokenRepo.set(token, repo);

  return token;
}

describe("runner authentication at /api/runner/ws", () => {
  it("refuses bad credentials before reaching any runner object", async () => {
    const alice = await seedUser(github, "user_alice", 201);
    const bob = await seedUser(github, "user_bob", 202);
    const aliceCs = await createCodespace(alice.appToken, REPO);
    const bobCs = await createCodespace(bob.appToken, REPO);
    const aliceToken = codespaceToken(alice, REPO, aliceCs);
    const bobToken = codespaceToken(bob, REPO, bobCs);

    const cases: Array<{ name: string; token: string; codespaceName: string; status: number }> = [
      { name: "unknown token", token: "ghs_not_a_real_token", codespaceName: aliceCs, status: 401 },
      { name: "empty token", token: "", codespaceName: aliceCs, status: 401 },
      { name: "token of a different user", token: bobToken, codespaceName: aliceCs, status: 403 },
      { name: "a Codespace the user does not own", token: aliceToken, codespaceName: bobCs, status: 403 },
      { name: "a Codespace that does not exist", token: aliceToken, codespaceName: "cs-nope", status: 403 },
      { name: "a malformed Codespace name", token: aliceToken, codespaceName: "../../etc", status: 400 },
    ];

    for (const testCase of cases) {
      const runner = new FakeRunner(testCase.codespaceName, REPO, testCase.token);
      expect(await runner.connect({ token: testCase.token }), testCase.name).toBe(testCase.status);
    }

    // A GitHub user with no DevSpace account is refused too.
    github.tokens.set("ghs_stranger", 999);
    expect(await new FakeRunner(aliceCs, REPO, "ghs_stranger").connect()).toBe(403);

    for (const [userId, repo] of [
      [alice.userId, REPO],
      [bob.userId, REPO],
    ] as const) {
      expect(await untouched(userId, repo), `${userId} ${repo}`).toBe(true);
    }
  });

  /**
   * Law: a connection becomes the runner of (user, repository) only if the presented token itself
   * can push to that repository, the Codespace is DevSpace's own and running, and the runner object
   * created or adopted exactly that Codespace and has not stopped it. Every other combination is
   * refused, and a refused connection never becomes that object's runner.
   */
  it("accepts exactly the Codespace DevSpace runs for the repository, presented with a token scoped to it", async () => {
    type Token = "own" | "other_codespace" | "app";

    type Target = { readonly displayName: "devspace" | "user"; readonly state: CodespaceState; readonly recorded: "this" | "none" };

    const tokens: Token[] = ["own", "other_codespace", "app"];

    const targets: Target[] = [
      { displayName: "devspace", state: "Available", recorded: "this" },
      { displayName: "devspace", state: "Starting", recorded: "this" },
      { displayName: "devspace", state: "ShuttingDown", recorded: "this" },
      { displayName: "devspace", state: "Shutdown", recorded: "this" },
      { displayName: "devspace", state: "Available", recorded: "none" },
      { displayName: "user", state: "Available", recorded: "none" },
    ];

    let serial = 0;

    for (const target of targets) {
      for (const token of tokens) {
        serial += 1;
        const user = await seedUser(github, `user_law_${serial}`, 300 + serial);
        const label = `${token} -> ${JSON.stringify(target)}`;

        let name: string;

        if (target.recorded === "this") {
          name = await startedByDevSpace(user, REPO);
        } else {
          name = await createCodespace(user.appToken, REPO, target.displayName === "devspace" ? DEVSPACE_CODESPACE_DISPLAY_NAME : "my laptop setup");
        }

        github.setState(name, target.state);
        // Another of the user's Codespaces, on a public fork, running code the user did not write.
        const fork = await createCodespace(user.appToken, OTHER_REPO, "my fork");
        const presented = token === "own" ? codespaceToken(user, REPO, name) : token === "other_codespace" ? codespaceToken(user, OTHER_REPO, fork) : user.appToken;

        const accept =
          token !== "other_codespace" && target.displayName === "devspace" && (target.state === "Available" || target.state === "Starting") && target.recorded === "this";

        const runner = new FakeRunner(name, REPO, presented);
        const status = await runner.connect();
        expect(status === 101, `${label}: upgrade ${status}`).toBe(accept);

        if (accept) {
          await waitConnected(runnerStub(user.userId, REPO));
        } else {
          const after = await runnerStub(user.userId, REPO).getRunnerStatus();
          expect(after.connected, `${label}: became the runner`).toBe(false);
        }

        runner.disconnect();
      }
    }
  });

  it("refuses a runner reconnecting after DevSpace stopped its Codespace, until DevSpace starts it again", async () => {
    const user = await seedUser(github, "user_reconnect", 401);
    const stub = runnerStub(user.userId, REPO);
    const name = await startedByDevSpace(user, REPO);
    const token = codespaceToken(user, REPO, name);
    const runner = new FakeRunner(name, REPO, token);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);

    const stopped = await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(stopped.ok && stopped.stopped).toBe(true);

    // GitHub keeps the container up a few seconds while ShuttingDown; its runner, or its supervisor, dials back in.
    github.setState(name, "ShuttingDown");
    expect(await runner.connect()).toBe(409);
    // Even a runner GitHub still reports Available is refused: DevSpace stopped it.
    github.setState(name, "Available");
    expect(await runner.connect()).toBe(409);
    expect((await stub.getRunnerStatus()).lifecycle).toBe("stopped");

    github.setState(name, "Shutdown");
    const again = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main" });
    expect(again.ok && again.status).toBe("starting");
    github.setState(name, "Available");
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
  });

  it("drops a connection whose hello names a different Codespace or repository", async () => {
    const carol = await seedUser(github, "user_carol", 203);
    const carolCs = await startedByDevSpace(carol, REPO);
    const liar = new FakeRunner(carolCs, OTHER_REPO, codespaceToken(carol, REPO, carolCs));

    expect(await liar.connect()).toBe(101);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = await runnerStub(carol.userId, REPO).getRunnerStatus();

    expect(status.connected).toBe(false);
  });
});
