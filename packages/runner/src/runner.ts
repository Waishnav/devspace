import {
  encodeRunnerFrame,
  parseServerFrame,
  PING_MESSAGE,
  PONG_MESSAGE,
  RUNNER_PROTOCOL_VERSION,
  type RunnerResultBody,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
} from "@devspace/core";
import { z } from "zod";
import { RunnerError, toProtocolError } from "./errors.ts";
import { ExecManager } from "./exec.ts";
import { isMutation, runFileOperation } from "./files.ts";
import type { Logger } from "./log.ts";
import { WorktreePool } from "./worktrees.ts";

export const RUNNER_VERSION = "2.0.0";

export interface RunnerOptions {
  readonly url: string;
  readonly token: string;
  readonly codespaceName: string;
  readonly repository: string;
  readonly repoDir: string;
  readonly logger: Logger;
  /** Exit after this long without a server request while no command runs. */
  readonly idleMs?: number;
  readonly heartbeatMs?: number;
  readonly backoff?: { readonly initialMs: number; readonly maxMs: number };
  readonly maxWorktrees?: number;
}

export type RunnerExitReason = "shutdown" | "idle" | "signal";

/**
 * The daemon: dials out, says hello, and serves frames until told to stop.
 * The connection is disposable; worktrees and running commands are not.
 * A dropped socket only means reconnecting with backoff, and commands keep
 * running so their output can be resumed by `execId`.
 */
export class Runner {
  private readonly options: RunnerOptions;
  private readonly idleMs: number;
  private readonly heartbeatMs: number;
  private readonly execs: ExecManager;
  private readonly pool: WorktreePool;
  private socket: WebSocket | null = null;
  private stopped: RunnerExitReason | null = null;
  private lastRequestAt = Date.now();
  private resolveExit: ((reason: RunnerExitReason) => void) | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private wakeReconnect: (() => void) | null = null;

  private constructor(options: RunnerOptions, pool: WorktreePool, execs: ExecManager) {
    this.options = options;
    this.pool = pool;
    this.execs = execs;
    this.idleMs = options.idleMs ?? 30 * 60 * 1000;
    this.heartbeatMs = options.heartbeatMs ?? 30 * 1000;
    execs.setEmitter((frame) => this.send(frame));
  }

  static async create(options: RunnerOptions): Promise<Runner> {
    const env = { ...process.env };
    // Commands are the agent's; the runner's credential is not theirs to read.
    delete env.DEVSPACE_RUNNER_TOKEN;
    const execs = new ExecManager({ emit: () => undefined, env });

    const pool = await WorktreePool.open(options.repoDir, {
      isBusy: (workspaceId) => execs.isBusy(workspaceId),
      maxWorktrees: options.maxWorktrees,
    });

    return new Runner(options, pool, execs);
  }

  async run(): Promise<RunnerExitReason> {
    this.options.logger.info("runner.start", {
      repoRoot: this.pool.repoRoot,
      codespaceName: this.options.codespaceName,
      repository: this.options.repository,
      url: this.options.url,
    });

    const exit = new Promise<RunnerExitReason>((resolve) => {
      this.resolveExit = resolve;
    });

    const watchdog = setInterval(() => this.checkIdle(), Math.min(60_000, Math.max(1000, this.idleMs / 4)));
    void this.connectLoop();
    const reason = await exit;
    clearInterval(watchdog);

    return reason;
  }

  /** Stops reconnecting, ends every command (bounded), then lets `run` return. */
  async stop(reason: RunnerExitReason): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.stopped = reason;
    this.options.logger.info("runner.stop", { reason });

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.wakeReconnect?.();
    await this.execs.killAll();
    this.socket?.close(1000, reason);
    this.resolveExit?.(reason);
  }

  private async connectLoop(): Promise<void> {
    const { initialMs, maxMs } = this.options.backoff ?? { initialMs: 1000, maxMs: 60_000 };
    let delay = initialMs;

    while (!this.stopped) {
      const healthy = await this.connectOnce();

      if (this.stopped) {
        return;
      }

      delay = healthy ? initialMs : Math.min(delay * 2, maxMs);
      // Full jitter so a fleet of runners does not reconnect in lockstep.
      const wait = Math.round(delay / 2 + Math.random() * (delay / 2));
      this.options.logger.info("runner.reconnect", { inMs: wait });
      await new Promise<void>((resolve) => {
        this.wakeReconnect = resolve;
        this.reconnectTimer = setTimeout(resolve, wait);
      });
    }
  }

  /** One connection's lifetime. Resolves true if the server ever spoke to us. */
  private connectOnce(): Promise<boolean> {
    return new Promise((resolve) => {
      let heard = false;
      let lastInboundAt = Date.now();
      let heartbeat: NodeJS.Timeout | null = null;
      let socket: WebSocket;

      try {
        socket = new WebSocket(this.options.url, {
          headers: {
            authorization: `Bearer ${this.options.token}`,
            "x-codespace-name": this.options.codespaceName,
          },
        });
      } catch (error) {
        this.options.logger.warn("runner.connect_failed", { error: String(error) });
        resolve(false);

        return;
      }

      this.socket = socket;

      const finish = () => {
        if (heartbeat) {
          clearInterval(heartbeat);
        }

        if (this.socket === socket) {
          this.socket = null;
        }

        resolve(heard);
      };

      socket.addEventListener("open", () => {
        this.options.logger.info("runner.connected", {});
        void this.sendHello();
        heartbeat = setInterval(() => {
          // No inbound traffic (not even a pong) for a while: the connection
          // is dead even if TCP has not noticed. Drop it and reconnect.
          if (Date.now() - lastInboundAt > this.heartbeatMs * 2.5) {
            this.options.logger.warn("runner.heartbeat_timeout", {});
            socket.close(4000, "heartbeat timeout");
            finish();

            return;
          }

          this.sendRaw(PING_MESSAGE);
        }, this.heartbeatMs);
      });
      socket.addEventListener("message", (event) => {
        heard = true;
        lastInboundAt = Date.now();
        const text = z.string().safeParse(event.data);

        if (text.success) {
          void this.handleMessage(text.data);
        } else {
          this.options.logger.warn("runner.invalid_frame", { error: "binary messages are not frames" });
        }
      });
      socket.addEventListener("close", (event) => {
        this.options.logger.info("runner.disconnected", { code: event.code, reason: event.reason });
        finish();
      });
      socket.addEventListener("error", () => {
        // `close` always follows; the error event carries nothing useful.
      });
    });
  }

  private async sendHello(): Promise<void> {
    this.send({
      type: "hello",
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerVersion: RUNNER_VERSION,
      codespaceName: this.options.codespaceName,
      repository: this.options.repository,
      worktrees: await this.pool.summaries(),
      runningExecIds: this.execs.runningExecIds(),
    });
  }

  private send(frame: RunnerToServerFrame): void {
    this.sendRaw(encodeRunnerFrame(frame));
  }

  private sendRaw(message: string): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(message);
    }
  }

  private checkIdle(): void {
    if (this.execs.runningExecIds().length > 0) {
      this.lastRequestAt = Date.now();

      return;
    }

    if (Date.now() - this.lastRequestAt > this.idleMs) {
      void this.stop("idle");
    }
  }

  private async handleMessage(data: string): Promise<void> {
    const parsed = parseServerFrame(data);

    if (!parsed.ok) {
      this.options.logger.warn("runner.invalid_frame", { error: parsed.error });

      if (parsed.requestId !== undefined) {
        this.send({ type: "result", id: parsed.requestId, ok: false, error: { code: "invalid_frame", message: parsed.error } });
      }

      return;
    }

    const frame = parsed.frame;

    if (frame.type !== "ping" && frame.type !== "pong") {
      this.lastRequestAt = Date.now();
    }

    try {
      await this.dispatch(frame);
    } catch (error) {
      // Nothing a frame does may take the daemon down.
      this.options.logger.error("runner.dispatch_failed", { type: frame.type, error: String(error) });
    }
  }

  private async dispatch(frame: ServerToRunnerFrame): Promise<void> {
    const pool = this.pool;

    switch (frame.type) {
      case "ping":
        this.sendRaw(PONG_MESSAGE);

        return;
      case "pong":
        return;
      case "shutdown":
        await this.stop("shutdown");

        return;
      case "cancel":
        this.execs.cancel(frame.execId);

        return;
      case "handoff_in":
        return this.respond(frame.id, async () => {
          // Replacing the files under a running command would corrupt both.
          if (this.execs.isBusy(frame.workspaceId)) {
            throw new RunnerError("workspace_busy", `A command is still running in workspace "${frame.workspaceId}"; cancel it first.`);
          }

          const result = await pool.handoffIn(frame);
          this.options.logger.info("runner.handoff_in", { workspaceId: frame.workspaceId, files: frame.files.length });

          return { kind: "handoff_in", workspaceId: frame.workspaceId, ...result };
        });
      case "handoff_out":
        return this.respond(frame.id, async () => {
          const result = await pool.handoffOut(frame.workspaceId);
          this.options.logger.info("runner.handoff_out", {
            workspaceId: frame.workspaceId,
            files: result.files.length,
            skipped: result.skipped.length,
            bytes: result.totalBytes,
          });

          return { kind: "handoff_out", workspaceId: frame.workspaceId, ...result };
        });
      case "discard_worktree":
        return this.respond(frame.id, async () => {
          await this.execs.killWorkspace(frame.workspaceId);
          const removed = await pool.discard(frame.workspaceId);
          this.options.logger.info("runner.discard_worktree", { workspaceId: frame.workspaceId, removed });

          return { kind: "discard_worktree", workspaceId: frame.workspaceId, removed };
        });
      case "handoff_ack":
        return this.respond(frame.id, async () => {
          const released = await pool.acknowledge(frame.workspaceId, frame.tree);
          this.options.logger.info("runner.handoff_ack", { workspaceId: frame.workspaceId, released });

          return { kind: "handoff_ack", workspaceId: frame.workspaceId, released };
        });
      case "file_op":
        return this.respond(frame.id, async () => {
          const worktree = pool.require(frame.workspaceId);
          pool.touch(frame.workspaceId);
          const run = () => runFileOperation(worktree, frame.operation);

          return isMutation(frame.operation) ? pool.withWorkspace(frame.workspaceId, run) : run();
        });
      case "exec_request": {
        let cwd: string;

        try {
          cwd = pool.require(frame.workspaceId);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.send({ type: "result", id: frame.id, ok: false, error: toProtocolError(failure) });

          return;
        }

        const resumed = this.execs.knows(frame.execId);

        if (frame.resumeOnly && !resumed) {
          this.send({ type: "result", id: frame.id, ok: false, error: { code: "not_found", message: `Unknown exec "${frame.execId}".` } });

          return;
        }

        pool.touch(frame.workspaceId);
        // The acknowledgement goes out before any output or result frame.
        this.send({ type: "result", id: frame.id, ok: true, body: { kind: "exec_started", execId: frame.execId, resumed } });
        this.execs.start({
          execId: frame.execId,
          workspaceId: frame.workspaceId,
          cwd,
          command: frame.command,
          timeoutMs: frame.timeoutMs,
          fromOffset: frame.fromOffset,
        });
        this.options.logger.info("runner.exec", { workspaceId: frame.workspaceId, execId: frame.execId, resumed });

        return;
      }
    }
  }

  private async respond(id: string, task: () => Promise<RunnerResultBody>): Promise<void> {
    try {
      this.send({ type: "result", id, ok: true, body: await task() });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.send({ type: "result", id, ok: false, error: toProtocolError(failure) });
    }
  }
}
