import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  encodeRunnerFrame,
  parseRunnerFrame,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
} from "@devspace/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { makeRepo, type TempRepo } from "./helpers.ts";

const TOKEN = "runner-token-must-never-be-logged";
const BUNDLE = fileURLToPath(new URL("../dist/devspace-runner.mjs", import.meta.url));

// Set to another Node binary (for example the oldest supported 22.x) to check the bundle there.
const RUNNER_NODE = process.env.DEVSPACE_TEST_RUNNER_NODE ?? process.execPath;

/** Stands in for RepoRunnerDO: accepts one runner at a time and speaks the protocol. */
class FakeServer {
  readonly wss: WebSocketServer;
  readonly rejectedUpgrades: string[] = [];
  private socket: WebSocket | null = null;
  private inbox: RunnerToServerFrame[] = [];
  private waiters: (() => void)[] = [];
  connections = 0;

  constructor() {
    this.wss = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      verifyClient: ({ req }, done) => {
        const ok = req.headers.authorization === `Bearer ${TOKEN}` && req.headers["x-codespace-name"] === "cs-test";

        if (!ok) this.rejectedUpgrades.push(String(req.headers.authorization));
        done(ok, 401);
      },
    });
    this.wss.on("connection", (socket) => {
      this.connections += 1;
      this.socket = socket;
      socket.on("message", (data, isBinary) => {
        // The runner only ever sends text frames.
        expect(isBinary).toBe(false);
        const parsed = parseRunnerFrame(data.toString("utf8"));
        // Every frame the runner sends must satisfy the shared schema.
        expect(parsed.ok, parsed.ok ? "" : parsed.error).toBe(true);

        if (parsed.ok) this.inbox.push(parsed.frame);

        for (const wake of this.waiters.splice(0)) wake();
      });
    });
  }

  get url(): string {
    const { port } = z.object({ port: z.number() }).parse(this.wss.address());

    return `ws://127.0.0.1:${port}/api/runner/ws`;
  }

  async next<T extends RunnerToServerFrame>(predicate: (frame: RunnerToServerFrame) => frame is T, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      for (const [index, frame] of this.inbox.entries()) {
        if (predicate(frame)) {
          this.inbox.splice(index, 1);

          return frame;
        }
      }

      if (Date.now() > deadline) throw new Error("timed out waiting for a frame");
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
  }

  sendRaw(message: string | Buffer): void {
    this.socket?.send(message);
  }

  send(frame: ServerToRunnerFrame): void {
    this.sendRaw(encodeRunnerFrame(frame));
  }

  async request(frame: Extract<ServerToRunnerFrame, { id: string }>) {
    this.send(frame);

    return this.result(frame.id);
  }

  async result(id: string) {
    return this.next((candidate): candidate is Extract<RunnerToServerFrame, { type: "result" }> => candidate.type === "result" && candidate.id === id);
  }

  dropConnection(): void {
    this.socket?.terminate();
  }
}

function ok<K extends string>(result: Extract<RunnerToServerFrame, { type: "result" }>, kind: K) {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  expect(result.body.kind).toBe(kind);

  // SAFETY: the expectation above has just checked that `body.kind` is `kind`.
  return result.body as Extract<typeof result.body, { kind: K }>;
}

describe("devspace-runner end to end", () => {
  let repo: TempRepo;
  let server: FakeServer;
  let runner: ChildProcess;
  let stderr = "";
  let exited: Promise<number | null>;

  beforeAll(async () => {
    const build = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/build.mjs", import.meta.url))], { encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);

    repo = makeRepo({
      ".gitignore": "node_modules/\n",
      "README.md": "# fixture\n\nhello world\n",
      "src/old.ts": "export const old = true;\n",
      "docs/remove-me.md": "bye\n",
    });
    server = new FakeServer();
    await new Promise((resolve) => server.wss.once("listening", resolve));

    runner = spawn(RUNNER_NODE, [BUNDLE], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DEVSPACE_RUNNER_TOKEN: TOKEN,
        CODESPACE_NAME: "cs-test",
        GITHUB_REPOSITORY: "octo/fixture",
        DEVSPACE_RUNNER_URL: server.url,
        DEVSPACE_REPO_DIR: repo.dir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    runner.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    exited = new Promise((resolve) => runner.on("exit", (code) => resolve(code)));
  });

  afterAll(() => {
    runner?.kill("SIGKILL");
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

    const out = ok(await server.request({ type: "handoff_out", id: "h-out", workspaceId: "ws-1" }), "handoff_out");
    expect(out.skipped).toEqual([]);
    expect(out.baseSha).toBe(repo.sha);
    expect(out.files).toEqual([
      { path: "README.md", change: "modified", content: "# fixture\n\nhello codespace\n" },
      { path: "docs/remove-me.md", change: "deleted", content: null },
      { path: "exec.txt", change: "added", content: "made by exec\n" },
      { path: "src/gen.ts", change: "added", content: "gen\n" },
    ]);

    // The connection is disposable: after a drop the runner reconnects and reports its worktrees.
    server.dropConnection();
    const again = await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "hello" }> => frame.type === "hello");
    expect(again.worktrees).toEqual([expect.objectContaining({ workspaceId: "ws-1", baseSha: repo.sha, handedOut: true })]);
    expect(server.connections).toBe(2);

    server.send({ type: "shutdown", reason: "test done" });
    expect(await exited).toBe(0);
    expect(stderr).toContain("runner.handoff_out");
    expect(stderr).not.toContain(TOKEN);
    expect(server.rejectedUpgrades).toEqual([]);
  }, 60_000);
});
