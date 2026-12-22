import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { encodeRunnerFrame } from "@devspace/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_STOP_ATTEMPTS, type RepoRunnerDO } from "../src/repo-runner-do.ts";
import {
  BASE_SHA,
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

const ORG = "org_life";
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

async function handIn(user: TestUser, workspaceId: string) {
  await seedWorkspace(ORG, workspaceId, user.userId, REPO);
  const result = await runnerStub(user.userId, REPO).handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId });

  if (!result.ok) {
    throw new Error(result.error);
  }
}

async function activity(stub: ReturnType<typeof runnerStub>) {
  const status = await stub.getRunnerStatus();

  return { lastActivityAt: status.lastActivityAt, idleStopAt: status.idleStopAt };
}

describe("identity before anything destructive, and one lifecycle at a time", () => {
  it("refuses rebuild, destroy and stop from another identity without touching the Codespace", async () => {
    const { user, stub, codespaceName } = await startedRunner("user_id_check", 501);
    const attacker = { userId: "attacker_user", repo: REPO, githubToken: user.appToken };

    const rebuilt = await stub.rebuild({ ...attacker, operationId: "op", ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json", force: true });
    const destroyed = await stub.destroyCodespace({ ...attacker, force: true });
    const stopped = await stub.stopNow(attacker);

    for (const result of [rebuilt, destroyed, stopped]) {
      expect(!result.ok && result.status).toBe(403);
    }

    expect(github.live(REPO).map((codespace) => codespace.name)).toEqual([codespaceName]);
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Available");
  });

  it("never leaves two Codespaces when rebuild races ensureStarted", async () => {
    const user = await seedUser(github, "user_rebuild_race", 502);
    const stub = runnerStub(user.userId, REPO);
    const input = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" };
    await stub.ensureStarted(input);

    await Promise.all([
      stub.rebuild({ ...input, force: true }),
      stub.ensureStarted(input),
      stub.ensureStarted(input),
      stub.rebuild({ ...input, force: true }),
      stub.ensureStarted(input),
    ]);

    expect(github.live(REPO)).toHaveLength(1);
    expect((await stub.getRunnerStatus()).codespaceName).toBe(github.live(REPO)[0]?.name);
  });
});

describe("only work DevSpace asked for counts as activity", () => {
  it("ignores stray, replayed and reconnect frames for the idle deadline", async () => {
    const { user, stub, runner } = await startedRunner("user_stray", 503);
    await handIn(user, "ws_stray");
    const ran = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_stray", command: "echo hi", waitMs: 2000 });
    expect(ran.ok && ran.status).toBe("finished");
    const finishedId = ran.ok ? ran.execId : "";
    const before = await activity(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const result = (execId: string) =>
      encodeRunnerFrame({ type: "exec_result", execId, reason: "exited", exitCode: 0, signal: null, durationMs: 1, outputBytes: 0, droppedBytes: 0 });

    runner.sendRaw(result("ex_never_existed"));
    runner.sendRaw(result(finishedId));
    runner.sendRaw(encodeRunnerFrame({ type: "exec_output", execId: "ex_never_existed", stream: "stdout", offset: 0, data: "noise" }));
    runner.sendRaw(encodeRunnerFrame({ type: "result", id: "no-such-request", ok: true, body: { kind: "write", path: "x", bytes: 1 } }));
    runner.sendHello();
    await settle();

    expect(await activity(stub)).toEqual(before);
  });
});

describe("deleting a workspace the Codespace owns", () => {
  it("is refused on the edge unless the Codespace's changes are explicitly discarded", async () => {
    const { user } = await startedRunner("user_del", 504);
    await handIn(user, "ws_del");
    const edge = workspaceStub(ORG, "ws_del");

    const refused = await edge.destroy(ORG);
    expect(!refused.ok && refused.status).toBe(409);

    const discarded = await edge.destroy(ORG, { discardCodespaceChanges: true });
    expect(discarded.ok && discarded.deleted).toBe(true);
  });

  it("drops one workspace from the runner: nothing is accepted for it afterwards and its worktree is gone", async () => {
    const { user, stub, runner } = await startedRunner("user_drop", 505);
    await handIn(user, "ws_drop_live");
    await handIn(user, "ws_drop_later");
    runner.write("ws_drop_live", "src/a.ts", "unsynced work being discarded\n");

    const dropped = await stub.dropWorkspace({ organizationId: ORG, workspaceId: "ws_drop_live" });
    expect(dropped.ok).toBe(true);
    expect(runner.worktrees.has("ws_drop_live")).toBe(false);

    const read = await stub.fileOp({ organizationId: ORG, userId: user.userId, workspaceId: "ws_drop_live", operation: { op: "write", path: "src/a.ts", content: "x" } });
    const exec = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_drop_live", command: "echo hi" });
    const out = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId: "ws_drop_live" });

    for (const refused of [read, exec, out]) {
      expect(refused.ok).toBe(false);
    }

    // Dropped while the runner is away: the worktree goes as soon as it reconnects.
    runner.disconnect();
    await waitConnected(stub, false);
    expect((await stub.dropWorkspace({ organizationId: ORG, workspaceId: "ws_drop_later" })).ok).toBe(true);
    expect(runner.worktrees.has("ws_drop_later")).toBe(true);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    await settle();
    expect(runner.worktrees.has("ws_drop_later")).toBe(false);
    expect((await stub.getRunnerStatus()).ownedWorkspaces).toEqual([]);
  });
});

type RowState = "none" | "claiming" | "owned" | "releasing";

type MarkerState = "edge" | "codespace" | "needs_wake" | "deleted";

const ROWS: RowState[] = ["none", "claiming", "owned", "releasing"];
const MARKERS: MarkerState[] = ["edge", "codespace", "needs_wake", "deleted"];

describe("WorkspaceDO's marker is the truth; the runner's rows are a cache", () => {
  it("from any row x marker combination, forced destroy leaves every listed workspace writable on the edge and no row", async () => {
    let index = 0;

    for (const connected of [true, false]) {
      for (const row of ROWS) {
        for (const marker of MARKERS) {
          index += 1;
          const { user, stub, runner } = await startedRunner(`user_rec_${index}`, 600 + index);
          const workspaceId = `ws_rec_${index}`;
          await seedWorkspace(ORG, workspaceId, user.userId, REPO);
          const edge = workspaceStub(ORG, workspaceId);
          const party = { organizationId: ORG, userId: user.userId, repo: REPO };

          // Reach the marker through the real transitions; then put any row beside it (a crash at any step).
          if (marker !== "edge" && marker !== "deleted") {
            const handed = await stub.handoffIn({ operationId: "op", ...party, workspaceId });
            expect(handed.ok).toBe(true);
            runner.write(workspaceId, "src/a.ts", "only in the codespace\n");

            if (marker === "needs_wake") {
              await edge.markNeedsWake({ ...party, reason: "test" });
            }
          }

          if (marker === "deleted") {
            await edge.destroy(ORG, { discardCodespaceChanges: true });
          }

          await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
            state.storage.sql.exec("DELETE FROM runner_workspaces WHERE workspace_id = ?", workspaceId);

            if (row !== "none") {
              state.storage.sql.exec(
                "INSERT INTO runner_workspaces (workspace_id, organization_id, status, updated_at) VALUES (?, ?, ?, ?)",
                workspaceId,
                ORG,
                row,
                Date.now(),
              );
            }
          });

          if (!connected) {
            runner.disconnect();
            await waitConnected(stub, false);
          }

          await evictDurableObject(stub).catch(() => undefined);
          const label = `connected=${connected} row=${row} marker=${marker}`;

          // A non-forced destroy refuses only when the workspace truly has Codespace-only changes.
          const gentle = await stub.destroyCodespace({ userId: user.userId, repo: REPO, githubToken: user.appToken, workspaces: [{ organizationId: ORG, workspaceId }] });
          // Connected, the worktree syncs back first; only a Codespace that cannot be reached holds changes alone.
          const codespaceOnly = !connected && (marker === "codespace" || marker === "needs_wake");

          expect(gentle.ok, `${label}: ${gentle.ok ? "" : gentle.error}`).toBe(!codespaceOnly);

          if (!gentle.ok) {
            // The refusal names exactly what a forced destroy would discard.
            expect("codespaceOnlyChanges" in gentle && gentle.codespaceOnlyChanges, label).toEqual([workspaceId]);
            const forced = await stub.destroyCodespace({ userId: user.userId, repo: REPO, githubToken: user.appToken, force: true, workspaces: [{ organizationId: ORG, workspaceId }] });
            expect(forced.ok, label).toBe(true);
          }

          expect((await stub.getRunnerStatus()).ownedWorkspaces, label).toEqual([]);

          if (marker !== "deleted") {
            const write = await edge.writeFile({ organizationId: ORG, path: "src/a.ts", content: "edge again\n" });
            expect(write.ok, `${label}: ${write.ok ? "" : write.error}`).toBe(true);
          }
        }
      }
    }
  }, 300_000);

  it("repairs a stale releasing row instead of counting it against the pool", async () => {
    const { user, stub } = await startedRunner("user_slots", 520);
    await seedWorkspace(ORG, "ws_slot", user.userId, REPO);

    // Ten rows left behind by sync-backs that completed on the edge before a crash.
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      for (let slot = 0; slot < 10; slot += 1) {
        state.storage.sql.exec(
          "INSERT INTO runner_workspaces (workspace_id, organization_id, status, updated_at) VALUES (?, ?, 'releasing', ?)",
          `ws_gone_${slot}`,
          ORG,
          Date.now(),
        );
      }
    });

    const handed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_slot" });
    expect(handed.ok, handed.ok ? "" : handed.error).toBe(true);
  });
});

describe("the idle alarm and a runner that vanished", () => {
  it("stops the Codespace when the runner disappeared mid-command", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_vanish", 530);
    await handIn(user, "ws_vanish");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_vanish", command: "hold" });
    expect(started.ok).toBe(true);
    runner.disconnect();
    await waitConnected(stub, false);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");
  });
});

describe("a newcomer replaces the runner only after proving itself", () => {
  it("keeps the healthy runner when a second connection sends a bad hello", async () => {
    const { user, stub, runner } = await startedRunner("user_newcomer", 540);
    await handIn(user, "ws_newcomer");
    const liar = new FakeRunner(runner.codespaceName, "Waishnav/other-repo", user.codespaceToken);

    expect(await liar.connect()).toBe(101);
    await settle();

    expect((await stub.getRunnerStatus()).connected).toBe(true);
    const read = await stub.fileOp({ organizationId: ORG, userId: user.userId, workspaceId: "ws_newcomer", operation: { op: "read", path: "README.md" } });
    expect(read.ok).toBe(true);
  });

  it("ignores everything an unproven connection says before its hello", async () => {
    const { user, stub, runner } = await startedRunner("user_unproven", 541);
    await handIn(user, "ws_unproven");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_unproven", command: "hold" });
    const execId = started.ok ? started.execId : "";
    const unproven = new FakeRunner(runner.codespaceName, REPO, user.codespaceToken);

    expect(await unproven.connect({ hello: false })).toBe(101);
    unproven.sendRaw(encodeRunnerFrame({ type: "exec_result", execId, reason: "exited", exitCode: 0, signal: null, durationMs: 1, outputBytes: 0, droppedBytes: 0 }));
    await settle();

    const polled = await stub.pollExec({ organizationId: ORG, userId: user.userId, execId });
    expect(polled.ok && polled.status).toBe("running");
  });
});

describe("bounded frames", () => {
  it("keeps at most 1 MiB of output in memory whatever the chunking, and reports the rest as truncated", async () => {
    const { user, stub, runner } = await startedRunner("user_chunks", 550);
    await handIn(user, "ws_chunks");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_chunks", command: "hold" });
    const execId = started.ok ? started.execId : "";
    const chunk = "a".repeat(64 * 1024);

    // 1.5 MiB in protocol-sized chunks; then an oversized frame, which must be refused unparsed.
    for (let offset = 0; offset < 1.5 * 1024 * 1024; offset += chunk.length) {
      runner.sendRaw(encodeRunnerFrame({ type: "exec_output", execId, stream: "stdout", offset, data: chunk }));
    }

    runner.sendRaw(encodeRunnerFrame({ type: "exec_output", execId, stream: "stdout", offset: 1.5 * 1024 * 1024, data: "b".repeat(1.5 * 1024 * 1024) }));
    await settle(20);

    // One command's buffer holds at most 1 MiB, the oversized frame included.
    expect((await stub.getRunnerStatus()).bufferedOutputBytes).toBeLessThanOrEqual(1024 * 1024);
    const polled = await stub.pollExec({ organizationId: ORG, userId: user.userId, execId, fromOffset: 1024 * 1024 });
    expect(polled.ok && polled.output).not.toContain("b");
  });
});

describe("an empty cache never widens access, and the marker decides", () => {
  it("refuses a drop from another organization when the runner has no row for the workspace", async () => {
    const { user, stub, runner } = await startedRunner("user_drop_org", 560);
    await handIn(user, "ws_drop_org");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_drop_org", command: "hold" });
    const execId = started.ok ? started.execId : "";
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      state.storage.sql.exec("DELETE FROM runner_workspaces");
    });

    const foreign = await stub.dropWorkspace({ organizationId: "org_evil", workspaceId: "ws_drop_org" });
    expect(!foreign.ok && foreign.status).toBe(403);
    expect(runner.worktrees.has("ws_drop_org")).toBe(true);
    const polled = await stub.pollExec({ organizationId: ORG, userId: user.userId, execId });
    expect(polled.ok).toBe(true);

    // The owning organization may still drop it.
    expect((await stub.dropWorkspace({ organizationId: ORG, workspaceId: "ws_drop_org" })).ok).toBe(true);
    expect(runner.worktrees.has("ws_drop_org")).toBe(false);
  });

  it("does not keep a slot for a stale owned row once the marker says the edge holds the workspace", async () => {
    const { user, stub, runner } = await startedRunner("user_stale_row", 561);

    for (const [workspaceId, deleted] of [["ws_stale_edge", false], ["ws_stale_deleted", true]] as const) {
      await handIn(user, workspaceId);
      const out = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId });
      expect(out.ok && out.ownership).toBe("edge");

      if (deleted) {
        await workspaceStub(ORG, workspaceId).destroy(ORG);
      }

      // A crash left the row behind, and the runner's worktree is gone.
      runner.worktrees.delete(workspaceId);
      await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO runner_workspaces (workspace_id, organization_id, status, updated_at) VALUES (?, ?, 'owned', ?)",
          workspaceId,
          ORG,
          Date.now(),
        );
      });

      const again = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId });
      expect(again.ok && again.ownership, workspaceId).not.toBe("needs_wake");
      expect((await stub.getRunnerStatus()).ownedWorkspaces, workspaceId).toEqual([]);
    }
  });
});

describe("in-flight work is tied to the workspace generation it started for", () => {
  it("discards a handoff_out reply that crosses a drop and a re-created workspace with the same id", async () => {
    const { user, stub, runner } = await startedRunner("user_generation", 562);
    await handIn(user, "ws_gen");
    runner.write("ws_gen", "src/a.ts", "OLD-WORKSPACE-CONTENT\n");
    const edge = workspaceStub(ORG, "ws_gen");

    runner.beforeHandoffOutReply = async () => {
      expect((await stub.dropWorkspace({ organizationId: ORG, workspaceId: "ws_gen" })).ok).toBe(true);
      expect((await edge.destroy(ORG, { discardCodespaceChanges: true })).ok).toBe(true);
      await handIn(user, "ws_gen");
      runner.write("ws_gen", "src/a.ts", "NEW-WORKSPACE-CONTENT\n");
    };

    await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId: "ws_gen" });

    const ownership = await edge.getOwnership(ORG);
    expect(ownership.ok && ownership.ownership.owner).toBe("codespace");
    const read = await edge.readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(read.ok && read.content).not.toContain("OLD-WORKSPACE-CONTENT");
    expect(runner.read("ws_gen", "src/a.ts")).toBe("NEW-WORKSPACE-CONTENT\n");

    // The new generation still syncs back normally.
    const out = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId: "ws_gen" });
    expect(out.ok && out.ownership).toBe("edge");
    const synced = await edge.readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(synced.ok && synced.content).toContain("NEW-WORKSPACE-CONTENT");
  });
});

describe("a hello is the runner's statement of what is running", () => {
  it("stops the Codespace when the runner restarted and forgot a command", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_restart_exec", 563);
    await handIn(user, "ws_restart_exec");
    const started = await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_restart_exec", command: "hold" });
    expect(started.ok).toBe(true);

    runner.restart();
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    await settle(10);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");
  });

  it("leaves an alarm armed whenever it skips for a running command", async () => {
    const { user, stub, codespaceName } = await startedRunner("user_skip_armed", 564);
    await handIn(user, "ws_skip_armed");
    expect((await stub.exec({ organizationId: ORG, userId: user.userId, workspaceId: "ws_skip_armed", command: "hold" })).ok).toBe(true);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Available");
    expect(await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => state.storage.getAlarm())).not.toBeNull();
  });
});

describe("idle alarm while booting", () => {
  it("never stops a Codespace whose runner has not connected yet inside the boot window, and stops it after", async () => {
    const user = await seedUser(github, "user_boot", 131);
    const stub = runnerStub(user.userId, REPO);
    // A 1-minute idle setting: shorter than a Codespace takes to boot.
    const started = await stub.ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json", idleMinutes: 1 });
    expect(started.ok && started.status).toBe("starting");

    // The idle deadline passes while it is still booting: it keeps booting.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const name = started.ok ? started.codespaceName : "";
    expect(github.live(REPO).find((codespace) => codespace.name === name)?.state).toBe("Starting");
    const rearmed = (await stub.getRunnerStatus()).idleStopAt;
    expect(rearmed).not.toBeNull();

    // The boot window ends with no runner: then it is stopped, and nothing is re-armed.
    await runInDurableObject(stub, async (_instance: RepoRunnerDO, state) => {
      const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM runner_meta WHERE key = 'state'").one();
      const record = { ...JSON.parse(row.value), startRequestedAt: Date.now() - 11 * 60 * 1000 };
      state.storage.sql.exec("UPDATE runner_meta SET value = ? WHERE key = 'state'", JSON.stringify(record));
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(github.live(REPO).find((codespace) => codespace.name === name)?.state).toBe("Shutdown");
    expect((await stub.getRunnerStatus()).idleStopAt).toBeNull();
  });
});

describe("storage written by an older version", () => {
  it("an object whose runner_workspaces table predates claim_id keeps serving, with its rows", async () => {
    const user = await seedUser(github, "user_old_schema", 141);
    const stub = runnerStub(user.userId, REPO);
    await stub.getRunnerStatus();
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      state.storage.sql.exec("DROP TABLE runner_workspaces");
      state.storage.sql.exec(
        "CREATE TABLE runner_workspaces (workspace_id TEXT PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      );
      state.storage.sql.exec("INSERT INTO runner_workspaces VALUES ('ws_old', ?, 'owned', 1)", ORG);
    });
    await evictDurableObject(stub);

    const status = await stub.getRunnerStatus();
    expect(status.ownedWorkspaces.map((entry) => entry.workspaceId)).toEqual(["ws_old"]);
  });
});

describe("a Codespace nobody can reach", () => {
  it("is stopped once it has been up without a runner past the window, the caller is told, and retries never move its idle deadline", async () => {
    const user = await seedUser(github, "user_unreachable", 151);
    const stub = runnerStub(user.userId, REPO);
    const input = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json", idleMinutes: 5 };
    const first = await stub.ensureStarted(input);
    const name = first.ok ? first.codespaceName : "";
    // Up, but its runner never dials in.
    github.setState(name, "Available");

    const deadlines: Array<number | null> = [];

    for (let retry = 0; retry < 3; retry += 1) {
      const again = await stub.ensureStarted(input);
      expect(again.ok && again.status).toBe("starting");
      deadlines.push((await stub.getRunnerStatus()).idleStopAt);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(new Set(deadlines).size).toBe(1);

    // Past the window: stopped, and the caller hears why.
    await runInDurableObject(stub, (_instance: RepoRunnerDO, state) => {
      const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM runner_meta WHERE key = 'state'").one();
      const record = { ...JSON.parse(row.value), availableSeenAt: Date.now() - 4 * 60 * 1000 };
      state.storage.sql.exec("UPDATE runner_meta SET value = ? WHERE key = 'state'", JSON.stringify(record));
    });

    const stuck = await stub.ensureStarted(input);
    expect(stuck.ok).toBe(false);
    expect(!stuck.ok && stuck.error).toContain("never connected");
    expect(github.live(REPO).find((codespace) => codespace.name === name)?.state).toBe("Shutdown");
  });
});

describe("a start while GitHub is still stopping the Codespace", () => {
  it("starts nothing and claims no boot, and the next request once it is Shutdown starts it", async () => {
    const user = await seedUser(github, "user_stopping", 152);
    const stub = runnerStub(user.userId, REPO);
    const input = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" };
    const first = await stub.ensureStarted(input);
    const name = first.ok ? first.codespaceName : "";
    github.setState(name, "ShuttingDown");

    const during = await stub.ensureStarted(input);
    expect(during.ok && during.status).toBe("stopping");
    // Not "starting": the boot deadline and wake messages must not count from a previous boot.
    expect((await stub.getRunnerStatus()).lifecycle).not.toBe("starting");

    github.setState(name, "Shutdown");
    const after = await stub.ensureStarted(input);
    expect(after.ok && after.status).toBe("starting");
    expect(github.live(REPO).find((codespace) => codespace.name === name)?.state).toBe("Starting");
  });
});

describe("a stop that writes cross", () => {
  it("never reports superseded, and never leaves a workspace marked as held by a stopped Codespace", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_stop_race", 153);
    await handIn(user, "ws_stop_race");
    runner.write("ws_stop_race", "src/a.ts", "before the stop\n");

    // A machine command arrives mid-stop: it is refused (nothing is done), never accepted and then lost.
    let crossed: Awaited<ReturnType<typeof stub.handoffIn>> | null = null;
    runner.beforeHandoffOutReply = async () => {
      crossed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_stop_race" });

      if (crossed.ok) {
        runner.write("ws_stop_race", "src/b.ts", "written during the stop\n");
      }
    };

    const stopped = await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(stopped.ok && stopped.stopped).toBe(true);
    const outcomes = stopped.ok ? stopped.workspaces.map((entry) => entry.outcome) : [];
    expect(outcomes).not.toContain("superseded");
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Shutdown");

    const marker = await workspaceStub(ORG, "ws_stop_race").getOwnership(ORG);
    expect(marker.ok && marker.ownership.owner).not.toBe("codespace");

    expect(crossed).toMatchObject({ ok: false, status: 409 });
    const read = await workspaceStub(ORG, "ws_stop_race").readFile({ organizationId: ORG, path: "src/a.ts" });
    expect(read.ok && read.content).toContain("before the stop");
  });
});

describe("the workspace list after a sync-back", () => {
  it("shows as many dirty files as the workspace has", async () => {
    const { user, stub, runner } = await startedRunner("user_dirty_count", 154);
    await handIn(user, "ws_dirty_count");
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, 'life', 'life', 1)").bind(ORG).run();
    await env.DB.prepare(
      "INSERT INTO workspace (id, organization_id, user_id, repo_full_name, base_ref, base_sha, branch_name, status, dirty_files_count, created_at, updated_at) VALUES ('ws_dirty_count', ?, ?, ?, 'main', ?, 'devspace/ws_dirty_count', 'active', 0, 1, 1)",
    )
      .bind(ORG, user.userId, REPO, BASE_SHA)
      .run();

    for (const path of ["one.txt", "two.txt", "src/a.ts"]) {
      runner.write("ws_dirty_count", path, `changed ${path}\n`);
    }

    const out = await stub.handoffOut({ organizationId: ORG, userId: user.userId, workspaceId: "ws_dirty_count" });
    expect(out.ok && out.ownership).toBe("edge");
    const row = await env.DB.prepare("SELECT dirty_files_count AS n FROM workspace WHERE id = 'ws_dirty_count'").first<{ n: number }>();
    expect(row?.n).toBe(3);
  });
});

describe("an intentional stop is final", () => {
  it("retries a stop GitHub did not confirm a bounded number of times, refusing the runner meanwhile, then gives up", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_stop_retry", 160);
    github.failStops = Number.POSITIVE_INFINITY;

    const first = await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(first.ok && first.stopped).toBe(false);
    // Never left running without an alarm: the stop is tried again.
    expect((await activity(stub)).idleStopAt).not.toBeNull();
    // The runner (or its supervisor) dialling back in is refused: DevSpace is stopping this Codespace.
    expect(await runner.connect()).toBe(409);

    let alarms = 0;

    while ((await runDurableObjectAlarm(stub)) && alarms < 10) {
      alarms += 1;
    }

    // Bounded: MAX_STOP_ATTEMPTS requests in all, then no alarm; GitHub's own idle timer is the backstop.
    expect(github.stopRequests).toBe(MAX_STOP_ATTEMPTS);
    expect((await activity(stub)).idleStopAt).toBeNull();
    expect(github.codespaces.get(codespaceName)?.codespace.state).toBe("Available");
  });

  it("stops on a retry once GitHub answers, and then accrues no more time", async () => {
    const { user, stub } = await startedRunner("user_stop_retry_ok", 161);
    github.failStops = 1;

    expect((await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken })).ok).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const status = await stub.getRunnerStatus();
    expect(status.lifecycle).toBe("stopped");
    expect(status.idleStopAt).toBeNull();
    const used = status.secondsUsedToday;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await stub.getRunnerStatus()).secondsUsedToday).toBe(used);
  });

  it("leaves an idle deadline armed after any accepted connection", async () => {
    const { stub, runner } = await startedRunner("user_reconnect_alarm", 162);
    // Whatever left the object without an alarm, a runner reconnecting to a running Codespace re-arms one.
    await runInDurableObject(stub, async (_instance: RepoRunnerDO, state) => {
      await state.storage.deleteAlarm();
    });
    runner.disconnect();
    await waitConnected(stub, false);
    expect(await runner.connect()).toBe(101);
    await waitConnected(stub);
    expect((await activity(stub)).idleStopAt).not.toBeNull();
  });
});

/** WorkspaceDO's idle expiry, as its alarm runs it once the workspace's TTL has passed. */
async function expire(workspaceId: string): Promise<void> {
  const stub = workspaceStub(ORG, workspaceId);

  await runInDurableObject(stub, async (_instance, state) => {
    const row = state.storage.sql.exec<{ readonly value: string }>("SELECT value FROM devspace_meta WHERE key = 'metadata'").one();
    // SAFETY: devspace_meta stores JSON-serialized WorkspaceMetadata.
    const parsed = JSON.parse(row.value) as Record<string, string>;
    parsed.expiresAt = new Date(Date.now() - 1000).toISOString();
    state.storage.sql.exec("INSERT OR REPLACE INTO devspace_meta (key, value) VALUES ('metadata', ?)", JSON.stringify(parsed));
    await state.storage.setAlarm(Date.now() + 60_000);
  });

  // Metadata is cached in memory; the expiry reads it fresh, as after any restart.
  await evictDurableObject(stub);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await stub.getOwnership(ORG)).ok).toBe(false);
}

describe("a workspace that expires while the Codespace holds it", () => {
  /**
   * Law: once RepoRunnerDO learns a workspace no longer exists, the runner holds no worktree for it
   * (now, or as soon as it reconnects), so expirations never use up the runner's ten-worktree pool.
   */
  it("has its worktree discarded, whether the runner is there or away when DevSpace finds out", async () => {
    const { user, stub, runner, codespaceName } = await startedRunner("user_expired", 170);
    const held = ["ws_exp_live", "ws_exp_away"];

    for (const workspaceId of held) {
      await handIn(user, workspaceId);
      runner.write(workspaceId, "src/a.ts", `unsynced in ${workspaceId}\n`);
    }

    // Held by a running Codespace: the stop finds it gone and the connected runner discards it.
    await expire("ws_exp_live");
    await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(runner.worktrees.has("ws_exp_live")).toBe(false);

    // Left on the stopped Codespace's disk (needs_wake), then expired.
    expect((await workspaceStub(ORG, "ws_exp_away").getOwnership(ORG)).ok).toBe(true);
    await wake(user, codespaceName, runner);
    expect((await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: "ws_exp_away" })).ok).toBe(true);
    runner.disconnect();
    await waitConnected(stub, false);
    await expire("ws_exp_away");
    // The runner is away: the stop finds the workspace gone and queues the discard for its return.
    await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
    expect(runner.worktrees.has("ws_exp_away")).toBe(true);
    await wake(user, codespaceName, runner);
    await settle();
    expect(runner.worktrees.has("ws_exp_away")).toBe(false);
  });
});

async function wake(user: TestUser, codespaceName: string, runner: FakeRunner): Promise<void> {
  const started = await runnerStub(user.userId, REPO).ensureStarted({ operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main" });
  expect(started.ok).toBe(true);
  github.setState(codespaceName, "Available");
  expect(await runner.connect()).toBe(101);
  await waitConnected(runnerStub(user.userId, REPO));
}
