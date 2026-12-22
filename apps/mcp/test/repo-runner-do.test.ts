import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { MAX_WORKSPACE_FILE_BYTES } from "@devspace/core";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoRunnerDO } from "../src/repo-runner-do.ts";
import {
  FakeGitHub,
  FakeRunner,
  runnerStub,
  seedUser,
  seedWorkspace,
  settle,
  waitConnected,
  workspaceStub,
  type TestUser,
} from "./runner-fixtures.ts";

const ORG = "org_rr";
const REPO = "Waishnav/devspace-test-env";

let github: FakeGitHub;

beforeEach(() => {
  github = new FakeGitHub();
  github.install();
});

async function startedRunner(userId: string, githubId: number) {
  const user = await seedUser(github, userId, githubId);
  const stub = runnerStub(user.userId, REPO);
  const started = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" });

  if (!started.ok) {
    throw new Error(started.error);
  }

  github.setState(started.codespaceName, "Available");
  const runner = new FakeRunner(started.codespaceName, REPO, user.codespaceToken);
  expect(await runner.connect()).toBe(101);
  await waitConnected(stub);

  return { user, stub, runner, codespaceName: started.codespaceName };
}

/** The next command after a stop: DevSpace starts the Codespace again, and only then may its runner reconnect. */
async function wakeAgain(user: TestUser, codespaceName: string): Promise<void> {
  const started = await runnerStub(user.userId, REPO).ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main" });
  expect(started.ok && started.status).toBe("starting");
  github.setState(codespaceName, "Available");
}

async function handIn(user: TestUser, workspaceId: string) {
  await seedWorkspace(ORG, workspaceId, user.userId, REPO);
  const result = await runnerStub(user.userId, REPO).handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId });

  if (!result.ok) {
    throw new Error(result.error);
  }

  return result;
}

describe("RepoRunnerDO single flight", () => {
  it("creates at most one Codespace for any number of concurrent ensureStarted calls, and finds it again after eviction", async () => {
    const user = await seedUser(github, "user_sf", 101);
    const stub = runnerStub(user.userId, REPO);
    const input = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" };

    const results = await Promise.all(Array.from({ length: 12 }, () => stub.ensureStarted(input)));

    expect(github.live(REPO)).toHaveLength(1);
    const names = new Set(results.map((result) => (result.ok ? result.codespaceName : result.error)));
    expect(names).toEqual(new Set([github.live(REPO)[0]?.name]));

    // Lost in-memory state, and then lost durable state: still never a second Codespace.
    await evictDurableObject(stub);
    await Promise.all(Array.from({ length: 6 }, () => stub.ensureStarted(input)));
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      state.storage.sql.exec("DELETE FROM runner_meta");
    });
    await evictDurableObject(stub);
    const adopted = await stub.ensureStarted(input);

    expect(github.live(REPO)).toHaveLength(1);
    expect(adopted.ok && adopted.codespaceName).toBe(github.live(REPO)[0]?.name);
  });

  it("starts a stopped Codespace instead of creating one, and reports running once the runner says hello", async () => {
    const { user, stub, codespaceName } = await startedRunner("user_start", 102);

    expect((await stub.getRunnerStatus()).lifecycle).toBe("running");
    const again = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" });
    expect(again.ok && again.status).toBe("running");

    github.setState(codespaceName, "Shutdown");
    await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    github.setState(codespaceName, "Shutdown");
    const restarted = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" });

    expect(restarted.ok && restarted.status).toBe("starting");
    expect(github.live(REPO).map((codespace) => [codespace.name, codespace.state])).toEqual([[codespaceName, "Starting"]]);
  });
});

describe("RepoRunnerDO handoff and commands", () => {
  it("hands edge files in, serves file operations and commands, and refuses edge writes while the Codespace owns them", async () => {
    const { user, stub, runner } = await startedRunner("user_hand", 103);
    await seedWorkspace(ORG, "ws_hand", user.userId, REPO);
    const edge = workspaceStub(ORG, "ws_hand");
    await edge.writeFile({ organizationId: ORG, path: "src/a.ts", content: "export const a = 'edge';\n" });

    const handed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_hand" });
    expect(handed.ok && handed.mode).toBe("fresh");
    expect(runner.read("ws_hand", "src/a.ts")).toBe("export const a = 'edge';\n");

    const refused = await edge.writeFile({ organizationId: ORG, path: "src/a.ts", content: "diverge" });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.status).toBe(409);
    expect((await edge.execBash({ organizationId: ORG, command: "echo x > y.txt" })).ok).toBe(false);

    const read = await stub.fileOp({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hand", operation: { op: "read", path: "src/a.ts" } });
    expect(read.ok && read.body.kind === "read" && read.body.content).toBe("export const a = 'edge';\n");

    const ran = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hand", command: "write src/b.ts from-codespace", waitMs: 5000 });
    expect(ran.ok && ran.status).toBe("finished");
    expect(ran.ok && ran.output).toContain("ran: write src/b.ts");

    // Another organization never reaches this workspace through the runner.
    const foreign = await stub.fileOp({ organizationId: "org_other", userId: user.userId, workspaceId: "ws_hand", operation: { op: "read", path: "src/a.ts" } });
    expect(!foreign.ok && foreign.status).toBe(403);

    const out = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hand" });
    expect(out.ok && out.ownership).toBe("edge");
    const back = await edge.readFile({ organizationId: ORG, path: "src/b.ts" });
    expect(back.ok && back.content).toContain("from-codespace");
    expect((await edge.writeFile({ organizationId: ORG, path: "src/a.ts", content: "edge again" })).ok).toBe(true);
  });

  it("never loses an edge edit that lands while the handoff is in flight", async () => {
    const { user, stub, runner } = await startedRunner("user_race", 111);
    await seedWorkspace(ORG, "ws_race", user.userId, REPO);
    const edge = workspaceStub(ORG, "ws_race");
    runner.beforeHandoffInReply = async () => {
      const raced = await edge.writeFile({ organizationId: ORG, path: "src/a.ts", content: "written mid-handoff\n" });
      expect(raced.ok).toBe(true);
    };

    const handed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_race" });

    expect(handed.ok).toBe(true);
    expect(runner.read("ws_race", "src/a.ts")).toBe("written mid-handoff\n");
  });

  it("restores a file the Codespace reverted after a partial sync-back already carried its change", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_revert", 112);
    await handIn(user, "ws_revert");
    const original = runner.read("ws_revert", "src/a.ts");
    runner.write("ws_revert", "src/a.ts", "carried then reverted\n");
    runner.write("ws_revert", "big.bin", "skipped\n");
    runner.skipPaths.add("big.bin");
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const partial = await workspaceStub(ORG, "ws_revert").readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(partial.ok && partial.content).toContain("carried then reverted");

    runner.skipPaths.clear();
    await wakeAgain(user, codespaceName);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    const resumed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_revert" });
    expect(resumed.ok && resumed.mode).toBe("resume");
    runner.write("ws_revert", "src/a.ts", original);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const restored = await workspaceStub(ORG, "ws_revert").readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(restored.ok && restored.content).toContain(original?.trim() ?? "missing");
    expect(restored.ok && restored.content).not.toContain("carried then reverted");
  });

  it("stops accepting commands past the hourly abuse backstop", async () => {
    const { user, stub } = await startedRunner("user_rate", 104);
    await handIn(user, "ws_rate");
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM runner_meta WHERE key = 'state'").one();
      const parsed = { ...JSON.parse(row.value), execWindowStart: Date.now(), execsInWindow: 600 };
      state.storage.sql.exec("UPDATE runner_meta SET value = ? WHERE key = 'state'", JSON.stringify(parsed));
    });

    const refused = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_rate", command: "echo hi" });
    expect(!refused.ok && refused.status).toBe(429);
  });
});

describe("RepoRunnerDO hibernation", () => {
  it("keeps a connected runner usable across eviction and recovers an in-flight command without running it twice", async () => {
    const { user, stub, runner } = await startedRunner("user_hib", 105);
    await handIn(user, "ws_hib");

    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hib", command: "hold" });
    expect(started.ok && started.status).toBe("running");
    const execId = started.ok ? started.execId : "";

    await evictDurableObject(stub);

    // The socket survived: the runner is still connected and serves calls.
    expect((await stub.getRunnerStatus()).connected).toBe(true);
    const read = await stub.fileOp({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hib", operation: { op: "read", path: "README.md" } });
    expect(read.ok).toBe(true);

    // The command finishes while nothing is listening; its result reaches durable state.
    runner.finish(execId, "built 42 files\n");
    await settle();
    await evictDurableObject(stub);

    const polled = await stub.pollExec({ organizationId: ORG, userId: user.userId, execId, waitMs: 5000 });
    expect(polled.ok && polled.status).toBe("finished");
    expect(polled.ok && polled.output).toBe("built 42 files\n");
    expect(polled.ok && polled.outcome?.exitCode).toBe(0);

    // A runner restart forgets the command: a resume never runs it again.
    const second = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_hib", command: "hold" });
    const secondId = second.ok ? second.execId : "";
    runner.restart();
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    await evictDurableObject(stub);

    const lost = await stub.pollExec({ organizationId: ORG, userId: user.userId, execId: secondId });
    expect(lost.ok && lost.outcome?.reason).toBe("lost");
    expect(runner.runs.get(secondId)).toBe(1);
    expect(runner.runs.get(execId)).toBe(1);
  });

  it("answers heartbeats without waking the object, and keeps one runner connection", async () => {
    const { stub, runner } = await startedRunner("user_ping", 106);

    const autoResponse = await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      const pair = state.getWebSocketAutoResponse();

      return pair ? { request: pair.request, response: pair.response } : null;
    });

    expect(autoResponse).toEqual({ request: '{"type":"ping"}', response: '{"type":"pong"}' });

    const second = new FakeRunner(runner.codespaceName, runner.repository, `ghs_cs_user_ping`);
    expect(await second.connect()).toBe(101);
    await settle();
    const sockets = await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN).length);
    expect(sockets).toBe(1);
  });
});

describe("RepoRunnerDO idle alarm", () => {
  it("syncs every workspace back, stops the Codespace, and never reschedules", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_alarm", 107);
    await handIn(user, "ws_alarm_1");
    await handIn(user, "ws_alarm_2");
    runner.write("ws_alarm_1", "src/a.ts", "codespace one\n");
    runner.write("ws_alarm_2", "src/new.ts", "codespace two\n");
    runner.write("ws_alarm_2", "src/b.ts", null);

    expect(await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.storage.getAlarm())).not.toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    for (const [workspaceId, path, expected] of [
      ["ws_alarm_1", "src/a.ts", "codespace one\n"],
      ["ws_alarm_2", "src/new.ts", "codespace two\n"],
    ] as const) {
      const ownership = await workspaceStub(ORG, workspaceId).getOwnership(ORG);
      expect(ownership.ok && ownership.ownership.owner).toBe("edge");
      const read = await workspaceStub(ORG, workspaceId).readFile({ organizationId: ORG, path });
      expect(read.ok && read.content).toContain(expected.trim());
    }

    const deleted = await workspaceStub(ORG, "ws_alarm_2").readFile({ organizationId: ORG, path: "src/b.ts" });
    expect(deleted.ok).toBe(false);
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");
    expect(runner.shutdownReceived).toBe(1);

    // Terminal: no alarm left, and running the handler again does nothing.
    expect(await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.storage.getAlarm())).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect((await stub.getRunnerStatus()).lifecycle).toBe("stopped");
  });

  it("still stops the Codespace when a sync-back fails or is partial, leaving needs_wake; waking resumes on the worktree", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_fail", 108);
    await handIn(user, "ws_partial");
    await handIn(user, "ws_failed");
    runner.write("ws_partial", "src/a.ts", "carried\n");
    runner.write("ws_partial", "big.bin", "too large for the edge\n");
    runner.skipPaths.add("big.bin");
    runner.write("ws_failed", "src/b.ts", "only in the codespace\n");

    // ws_partial: one change is skipped. ws_failed: the runner cannot produce a handoff_out at all.
    const failedWorktree = runner.worktrees.get("ws_failed");
    runner.worktrees.delete("ws_failed");

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");

    for (const workspaceId of ["ws_partial", "ws_failed"]) {
      const ownership = await workspaceStub(ORG, workspaceId).getOwnership(ORG);
      expect(ownership.ok && ownership.ownership.owner).toBe("needs_wake");
      const write = await workspaceStub(ORG, workspaceId).writeFile({ organizationId: ORG, path: "src/a.ts", content: "edge write" });
      expect(!write.ok && write.status).toBe(409);
    }

    // What fit was kept on the edge.
    const carried = await workspaceStub(ORG, "ws_partial").readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(carried.ok && carried.content).toContain("carried");

    // Wake: the disk still holds both worktrees.
    if (failedWorktree) {
      runner.worktrees.set("ws_failed", failedWorktree);
    }

    runner.skipPaths.clear();
    await wakeAgain(user, codespaceName);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);

    for (const workspaceId of ["ws_partial", "ws_failed"]) {
      const resumed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId });
      expect(resumed.ok && resumed.mode).toBe("resume");
    }

    expect(runner.unsyncedHandoffIns).toBe(0);
    expect(runner.read("ws_failed", "src/b.ts")).toBe("only in the codespace\n");

    // The next complete sync-back carries everything.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const big = await workspaceStub(ORG, "ws_partial").readFile({ organizationId: ORG, path: "big.bin" });
    expect(big.ok && big.content).toContain("too large for the edge");
    const onlyThere = await workspaceStub(ORG, "ws_failed").readFile({ organizationId: ORG, path: "src/b.ts" });
    expect(onlyThere.ok && onlyThere.content).toContain("only in the codespace");
  });

  it("does not stop while a command is running, and syncs back with the runner gone by marking needs_wake", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_busy", 109);
    await handIn(user, "ws_busy");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_busy", command: "hold" });
    expect(started.ok).toBe(true);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(github.codespaces.get(codespaceName)?.codespace.state).not.toBe("Shutdown");

    // The command ends: that is activity, which arms the alarm again.
    runner.finish(started.ok ? started.execId : "", "done\n");
    await settle();
    expect(await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.storage.getAlarm())).not.toBeNull();

    runner.write("ws_busy", "src/a.ts", "changed\n");
    runner.disconnect();
    await waitConnected(stub, false);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const ownership = await workspaceStub(ORG, "ws_busy").getOwnership(ORG);
    expect(ownership.ok && ownership.ownership.owner).toBe("needs_wake");
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");
  });
});

describe("synced is something the edge confirms", () => {
  it("never lets the runner prune a worktree holding a change the edge refused", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_ack", 113);
    await handIn(user, "ws_ack");
    const huge = "h".repeat(MAX_WORKSPACE_FILE_BYTES + 1);
    // The runner reports this as an ordinary change; the edge's own ceiling refuses it.
    runner.write("ws_ack", "src/huge.ts", huge);
    runner.write("ws_ack", "src/a.ts", "small change\n");

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const ownership = await workspaceStub(ORG, "ws_ack").getOwnership(ORG);
    expect(ownership.ok && ownership.ownership.owner).toBe("needs_wake");

    // Pool pressure: the runner removes whatever it believes the edge holds.
    expect(runner.prune().map((entry) => entry.workspaceId)).toEqual([]);
    expect(runner.read("ws_ack", "src/huge.ts")).toBe(huge);

    // Wake, shrink the file, stop: now the edge takes everything and acknowledges it.
    await wakeAgain(user, codespaceName);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    expect((await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_ack" })).ok).toBe(true);
    runner.write("ws_ack", "src/huge.ts", "small now\n");
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const after = await workspaceStub(ORG, "ws_ack").getOwnership(ORG);
    expect(after.ok && after.ownership.owner).toBe("edge");
    expect(runner.prune().map((entry) => entry.workspaceId)).toEqual(["ws_ack"]);
  });

  it("does not let the runner prune a worktree the Codespace owns, even unchanged", async () => {
    const { user, runner } = await startedRunner("user_owned_prune", 114);
    await handIn(user, "ws_owned");

    expect(runner.prune()).toEqual([]);
  });
});

describe("RepoRunnerDO destroy", () => {
  it("refuses to destroy a Codespace holding the only copy of changes unless forced", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_destroy", 110);
    await handIn(user, "ws_destroy");
    runner.write("ws_destroy", "big.bin", "x");
    runner.skipPaths.add("big.bin");

    const refused = await stub.destroyCodespace({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(!refused.ok && refused.status).toBe(409);
    expect(github.codespaces.has(codespaceName)).toBe(true);

    const forced = await stub.destroyCodespace({ userId: user.userId, repo: REPO, githubToken: user.appToken, force: true });
    expect(forced.ok && forced.discarded).toEqual(["ws_destroy"]);
    expect(github.codespaces.has(codespaceName)).toBe(false);
    const ownership = await workspaceStub(ORG, "ws_destroy").getOwnership(ORG);
    expect(ownership.ok && ownership.ownership.owner).toBe("edge");
  });
});
