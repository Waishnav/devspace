import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RepoRunnerDO } from "../src/repo-runner-do.ts";
import { FakeGitHub, FakeRunner, runnerStub, seedUser, seedWorkspace, waitConnected } from "./runner-fixtures.ts";

const REPO = "Waishnav/devspace-test-env";

// This project runs with AUTONOMOUS_JOBS_ENABLED="false", as preview deployments do.
describe("RepoRunnerDO without autonomous jobs", () => {
  it("never sets an alarm, however much activity there is", async () => {
    const github = new FakeGitHub();
    github.install();
    const user = await seedUser(github, "user_noalarm", 301);
    const stub = runnerStub(user.userId, REPO);
    const started = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" });
    expect(started.ok).toBe(true);
    const runner = new FakeRunner(started.ok ? started.codespaceName : "", REPO, user.codespaceToken);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    await seedWorkspace("org_noalarm", "ws_noalarm", user.userId, REPO);
    const handed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: "org_noalarm", workspaceId: "ws_noalarm" });
    expect(handed.ok).toBe(true);
    const ran = await stub.exec({ organizationId: "org_noalarm", userId: user.userId, workspaceId: "ws_noalarm", command: "echo hi", waitMs: 2000 });
    expect(ran.ok).toBe(true);

    expect(await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.storage.getAlarm())).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect((await stub.getRunnerStatus()).idleStopAt).toBeNull();
  });
});
