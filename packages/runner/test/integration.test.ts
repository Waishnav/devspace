import type { RunnerToServerFrame } from "@devspace/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBundle, FakeServer, ok, startRunner, TOKEN, type RunningRunner } from "./fake-server.ts";
import { makeRepo, type TempRepo } from "./helpers.ts";

describe("devspace-runner end to end", () => {
  let repo: TempRepo;
  let server: FakeServer;
  let runner: RunningRunner;

  beforeAll(async () => {
    buildBundle();

    repo = makeRepo({
      ".gitignore": "node_modules/\n",
      "README.md": "# fixture\n\nhello world\n",
      "src/old.ts": "export const old = true;\n",
      "docs/remove-me.md": "bye\n",
    });
    server = new FakeServer();
    await new Promise((resolve) => server.wss.once("listening", resolve));

    runner = startRunner(server, repo.dir);
  });

  afterAll(() => {
    runner?.child.kill("SIGKILL");
    server?.wss.close();
    repo?.cleanup();
  });

  it("runs handoff_in, file ops, exec, and handoff_out on a real git repository", async () => {
    const hello = await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "hello" }> => frame.type === "hello");
    expect(hello).toMatchObject({ codespaceName: "cs-test", repository: "octo/fixture", worktrees: [], runningExecIds: [] });

    // Malformed frames are refused, never fatal.
    server.sendRaw("not json");
    server.sendRaw(Buffer.from([0xff, 0x00]));
    server.sendRaw(JSON.stringify({ type: "file_op", id: "bad-1" }));
    const bad = await server.result("bad-1");
    expect(bad).toMatchObject({ ok: false, error: { code: "invalid_frame" } });

    const handoffIn = ok(
      await server.request({
        type: "handoff_in",
        id: "h-in",
        workspaceId: "ws-1",
        repository: "octo/fixture",
        baseSha: repo.sha,
        files: [
          { path: "README.md", content: "# fixture\n\nhello edge\n" },
          { path: "src/new.ts", content: "export const fresh = 1;\n" },
          { path: "src/old.ts", content: null },
        ],
      }),
      "handoff_in",
    );

    expect(handoffIn).toMatchObject({ created: true, applied: 3 });

    expect(ok(await server.request({ type: "file_op", id: "r1", workspaceId: "ws-1", operation: { op: "read", path: "src/new.ts" } }), "read").content).toBe(
      "export const fresh = 1;\n",
    );
    ok(await server.request({ type: "file_op", id: "w1", workspaceId: "ws-1", operation: { op: "write", path: "src/gen.ts", content: "gen\n" } }), "write");
    ok(
      await server.request({
        type: "file_op",
        id: "e1",
        workspaceId: "ws-1",
        operation: { op: "edit", path: "README.md", edits: [{ oldText: "hello edge", newText: "hello codespace" }] },
      }),
      "edit",
    );

    const conflict = await server.request({
      type: "file_op",
      id: "e2",
      workspaceId: "ws-1",
      operation: { op: "edit", path: "README.md", edits: [{ oldText: "not there", newText: "x" }] },
    });

    expect(conflict).toMatchObject({ ok: false, error: { code: "edit_conflict" } });
    const escape = await server.request({ type: "file_op", id: "x1", workspaceId: "ws-1", operation: { op: "read", path: "../../../etc/passwd" } });
    expect(escape).toMatchObject({ ok: false, error: { code: "path_outside_worktree" } });

    const list = ok(await server.request({ type: "file_op", id: "l1", workspaceId: "ws-1", operation: { op: "list", recursive: true } }), "list");
    expect(list.entries.map((entry) => entry.path)).toEqual([".gitignore", "README.md", "docs/remove-me.md", "src/gen.ts", "src/new.ts"]);
    const grep = ok(await server.request({ type: "file_op", id: "g1", workspaceId: "ws-1", operation: { op: "grep", pattern: "codespace|fresh" } }), "grep");
    expect(grep.matches).toEqual([
      { path: "README.md", line: 3, text: "hello codespace" },
      { path: "src/new.ts", line: 1, text: "export const fresh = 1;" },
    ]);

    // exec: CI=true, no token in the environment, real filesystem effects.
    const command = [
      'echo "ci=$CI token=${DEVSPACE_RUNNER_TOKEN:-unset}"',
      "printf 'made by exec\\n' > exec.txt",
      "mkdir -p node_modules && echo ignored > node_modules/dep.js",
      "rm docs/remove-me.md",
      "echo oops >&2",
    ].join("; ");

    const started = ok(await server.request({ type: "exec_request", id: "x-1", execId: "exec-1", workspaceId: "ws-1", command }), "exec_started");
    expect(started.resumed).toBe(false);
    const result = await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "exec_result" }> => frame.type === "exec_result" && frame.execId === "exec-1");
    expect(result).toMatchObject({ reason: "exited", exitCode: 0 });

    // A caller that stopped waiting resumes by execId; the command does not run again.
    const resumed = ok(await server.request({ type: "exec_request", id: "x-2", execId: "exec-1", workspaceId: "ws-1", command, fromOffset: 0 }), "exec_started");
    expect(resumed.resumed).toBe(true);
    const replayed = await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "exec_output" }> => frame.type === "exec_output" && frame.stream === "stdout");
    expect(replayed.data).toContain("ci=true token=unset");
    await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "exec_result" }> => frame.type === "exec_result" && frame.execId === "exec-1");

    // A resume-only request for a command this process never ran fails instead of starting it.
    const unknown = await server.request({ type: "exec_request", id: "x-3", execId: "exec-unknown", workspaceId: "ws-1", command: "touch never-run.txt", resumeOnly: true });
    expect(unknown).toMatchObject({ ok: false, error: { code: "not_found" } });

    const out = ok(await server.request({ type: "handoff_out", id: "h-out", workspaceId: "ws-1" }), "handoff_out");
    expect(out.skipped).toEqual([]);
    expect(out.baseSha).toBe(repo.sha);
    expect(out.files).toEqual([
      { path: "README.md", change: "modified", content: "# fixture\n\nhello codespace\n" },
      { path: "docs/remove-me.md", change: "deleted", content: null },
      { path: "exec.txt", change: "added", content: "made by exec\n" },
      { path: "src/gen.ts", change: "added", content: "gen\n" },
    ]);

    // The report alone does not make the worktree synced; the edge's acknowledgement does.
    const stale = ok(await server.request({ type: "handoff_ack", id: "h-ack-0", workspaceId: "ws-1", tree: "0".repeat(40) }), "handoff_ack");
    expect(stale.released).toBe(false);
    const ack = ok(await server.request({ type: "handoff_ack", id: "h-ack", workspaceId: "ws-1", tree: out.tree }), "handoff_ack");
    expect(ack.released).toBe(true);

    // The connection is disposable: after a drop the runner reconnects and reports its worktrees.
    server.dropConnection();
    const again = await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "hello" }> => frame.type === "hello");
    expect(again.worktrees).toEqual([expect.objectContaining({ workspaceId: "ws-1", baseSha: repo.sha, handedOut: true })]);
    expect(server.connections).toBe(2);

    server.send({ type: "shutdown", reason: "test done" });
    expect(await runner.exited).toBe(0);
    expect(runner.stderr()).toContain("runner.handoff_out");
    expect(runner.stderr()).not.toContain(TOKEN);
    expect(server.rejectedUpgrades).toEqual([]);
  }, 60_000);
});
