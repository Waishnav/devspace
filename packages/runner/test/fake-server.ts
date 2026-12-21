import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  encodeRunnerFrame,
  parseRunnerFrame,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
} from "@devspace/core";
import { expect } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";

export const TOKEN = "runner-token-must-never-be-logged";
export const BUNDLE = fileURLToPath(new URL("../dist/devspace-runner.mjs", import.meta.url));

// Set to another Node binary (for example the oldest supported 22.x) to check the bundle there.
export const RUNNER_NODE = process.env.DEVSPACE_TEST_RUNNER_NODE ?? process.execPath;

/** Stands in for RepoRunnerDO: accepts one runner at a time and speaks the protocol. */
export class FakeServer {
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

export function ok<K extends string>(result: Extract<RunnerToServerFrame, { type: "result" }>, kind: K) {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  expect(result.body.kind).toBe(kind);

  // SAFETY: the expectation above has just checked that `body.kind` is `kind`.
  return result.body as Extract<typeof result.body, { kind: K }>;
}

export function buildBundle(): void {
  const build = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/build.mjs", import.meta.url))], { encoding: "utf8" });

  expect(build.status, build.stderr).toBe(0);
}

export interface RunningRunner {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  stderr(): string;
}

/** Starts the built bundle as a Codespace would, pointed at `server`. */
export function startRunner(server: FakeServer, repoDir: string): RunningRunner {
  let stderr = "";

  const child = spawn(RUNNER_NODE, [BUNDLE], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DEVSPACE_RUNNER_TOKEN: TOKEN,
      CODESPACE_NAME: "cs-test",
      GITHUB_REPOSITORY: "octo/fixture",
      DEVSPACE_RUNNER_URL: server.url,
      DEVSPACE_REPO_DIR: repoDir,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  return { child, exited: new Promise((resolve) => child.on("exit", (code) => resolve(code))), stderr: () => stderr };
}
