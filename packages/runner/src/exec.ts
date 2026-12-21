import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  MAX_ERROR_MESSAGE_CHARS,
  MAX_EXEC_BUFFERED_BYTES,
  MAX_EXEC_OUTPUT_CHUNK_BYTES,
  MAX_EXEC_TIMEOUT_MS,
  type ExecEndReason,
  type RunnerToServerFrame,
} from "@devspace/core";

type ExecOutput = Extract<RunnerToServerFrame, { type: "exec_output" }>;

type ExecResult = Extract<RunnerToServerFrame, { type: "exec_result" }>;

export type ExecFrame = ExecOutput | ExecResult;

interface Chunk {
  readonly stream: "stdout" | "stderr";
  readonly offset: number;
  readonly data: string;
  readonly bytes: number;
}

interface ExecRecord {
  readonly execId: string;
  readonly workspaceId: string;
  readonly startedAt: number;
  readonly chunks: Chunk[];
  bufferedBytes: number;
  totalBytes: number;
  droppedBytes: number;
  child: ChildProcess | null;
  endReason: ExecEndReason | null;
  result: ExecResult | null;
  finishedAt: number | null;
  timer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  /** Settles once the result is final and the process group has been reaped. */
  readonly done: Promise<void>;
  readonly settle: () => void;
}

export interface ExecManagerOptions {
  /** Where frames go; the runner swaps this as the connection comes and goes. */
  readonly emit: (frame: ExecFrame) => void;
  /** Environment for commands. The runner token must already be removed. */
  readonly env: NodeJS.ProcessEnv;
  readonly killGraceMs?: number;
  readonly retainFinishedMs?: number;
  readonly maxRetained?: number;
  readonly now?: () => number;
}

export interface ExecStart {
  readonly resumed: boolean;
}

interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface StartExecInput {
  readonly execId: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly command: string;
  readonly timeoutMs?: number;
  readonly fromOffset?: number;
}

/**
 * Commands run as `bash -lc` in their own process group, so timeout and
 * cancel kill everything the command started, not just the shell. Output is
 * buffered per `execId` (bounded) so a caller that stopped waiting, or a
 * connection that dropped, can resume from a byte offset. An `execId` never
 * runs twice: a repeated request is a resume.
 */
export class ExecManager {
  private readonly records = new Map<string, ExecRecord>();
  private readonly options: Required<Omit<ExecManagerOptions, "emit" | "env">> & Pick<ExecManagerOptions, "env">;
  private emitFrame: (frame: ExecFrame) => void;

  constructor(options: ExecManagerOptions) {
    this.emitFrame = options.emit;
    this.options = {
      env: options.env,
      killGraceMs: options.killGraceMs ?? 2000,
      retainFinishedMs: options.retainFinishedMs ?? 30 * 60 * 1000,
      maxRetained: options.maxRetained ?? 100,
      now: options.now ?? Date.now,
    };
  }

  setEmitter(emit: (frame: ExecFrame) => void): void {
    this.emitFrame = emit;
  }

  knows(execId: string): boolean {
    return this.records.has(execId);
  }

  runningExecIds(): string[] {
    return [...this.records.values()].flatMap((record) => (record.result === null ? [record.execId] : []));
  }

  isBusy(workspaceId: string): boolean {
    return [...this.records.values()].some((record) => record.workspaceId === workspaceId && record.result === null);
  }

  /** Starts the command, or replays it if `execId` is known. Returns whether it was a resume. */
  start(input: StartExecInput): ExecStart {
    const existing = this.records.get(input.execId);

    if (existing) {
      this.replay(existing, input.fromOffset ?? 0);

      return { resumed: true };
    }

    this.evictFinished();

    let settle = () => {};

    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });

    const record: ExecRecord = {
      execId: input.execId,
      workspaceId: input.workspaceId,
      startedAt: this.options.now(),
      chunks: [],
      bufferedBytes: 0,
      totalBytes: 0,
      droppedBytes: 0,
      child: null,
      endReason: null,
      result: null,
      finishedAt: null,
      timer: null,
      killTimer: null,
      done,
      settle,
    };

    this.records.set(input.execId, record);

    let child: ChildProcess;

    try {
      child = spawn("bash", ["-lc", input.command], {
        cwd: input.cwd,
        env: { ...this.options.env, CI: "true" },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      this.finish(record, "spawn_failed", null, null, error instanceof Error ? error.message : String(error));

      return { resumed: false };
    }

    record.child = child;
    const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, MAX_EXEC_TIMEOUT_MS);
    record.timer = setTimeout(() => this.kill(record, "timeout"), timeoutMs);

    for (const stream of ["stdout", "stderr"] as const) {
      const decoder = new StringDecoder("utf8");
      child[stream]?.on("data", (chunk: Buffer) => this.append(record, stream, decoder.write(chunk)));
      child[stream]?.on("end", () => this.append(record, stream, decoder.end()));
    }

    let exit: ExitStatus = { code: null, signal: null };

    child.on("error", (error) => {
      if (child.pid === undefined) {
        this.finish(record, "spawn_failed", null, null, error.message);
      }
    });
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      // Anything the command left running in its group (a backgrounded
      // server, a stuck child holding the pipes) goes with it, CI-style.
      this.signalGroup(record, "SIGKILL");
      // A descendant that escaped the group (setsid) can still hold the pipes
      // open; stop waiting for it so the result is not held hostage.
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, this.options.killGraceMs).unref();
    });
    child.on("close", () => {
      this.finish(record, record.endReason ?? "exited", exit.code, exit.signal);
    });

    return { resumed: false };
  }

  cancel(execId: string): void {
    const record = this.records.get(execId);

    if (record && record.result === null) {
      this.kill(record, "cancelled");
    }
  }

  /**
   * Cancels every running command and resolves once all of them have ended,
   * after the same SIGTERM-then-SIGKILL escalation a timeout uses. Bounded:
   * a group still alive after twice the grace is sent SIGKILL once more and
   * the wait ends.
   */
  async killAll(): Promise<void> {
    await this.killWhere(() => true);
  }

  /** Like killAll, for the commands of one workspace; they are then forgotten. */
  async killWorkspace(workspaceId: string): Promise<void> {
    await this.killWhere((record) => record.workspaceId === workspaceId);

    for (const [execId, record] of this.records) {
      if (record.workspaceId === workspaceId) {
        this.records.delete(execId);
      }
    }
  }

  private async killWhere(selected: (record: ExecRecord) => boolean): Promise<void> {
    const running = [...this.records.values()].filter((record) => record.result === null && selected(record));

    for (const record of running) {
      this.kill(record, "cancelled");
    }

    let bound: NodeJS.Timeout | undefined;

    const deadline = new Promise<void>((resolve) => {
      bound = setTimeout(resolve, this.options.killGraceMs * 2 + 1000);
    });

    await Promise.race([Promise.all(running.map((record) => record.done)), deadline]);
    clearTimeout(bound);

    for (const record of running) {
      this.signalGroup(record, "SIGKILL");
    }
  }

  private kill(record: ExecRecord, reason: ExecEndReason): void {
    record.endReason ??= reason;
    this.signalGroup(record, "SIGTERM");
    record.killTimer ??= setTimeout(() => this.signalGroup(record, "SIGKILL"), this.options.killGraceMs);
  }

  private signalGroup(record: ExecRecord, signal: NodeJS.Signals): void {
    const pid = record.child?.pid;

    if (pid === undefined) {
      return;
    }

    try {
      process.kill(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }

  private append(record: ExecRecord, stream: "stdout" | "stderr", data: string): void {
    // Every exec_output frame stays within the protocol's chunk bound.
    for (const piece of splitUtf8(data, MAX_EXEC_OUTPUT_CHUNK_BYTES)) {
      this.appendChunk(record, stream, piece);
    }
  }

  private appendChunk(record: ExecRecord, stream: "stdout" | "stderr", data: string): void {
    if (data.length === 0) {
      return;
    }

    const bytes = Buffer.byteLength(data, "utf8");
    const chunk: Chunk = { stream, offset: record.totalBytes, data, bytes };
    record.totalBytes += bytes;
    record.chunks.push(chunk);
    record.bufferedBytes += bytes;

    while (record.bufferedBytes > MAX_EXEC_BUFFERED_BYTES && record.chunks.length > 1) {
      const dropped = record.chunks.shift();

      if (dropped) {
        record.bufferedBytes -= dropped.bytes;
        record.droppedBytes += dropped.bytes;
      }
    }

    this.emitFrame({ type: "exec_output", execId: record.execId, stream, offset: chunk.offset, data });
  }

  private finish(
    record: ExecRecord,
    reason: ExecEndReason,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
  ): void {
    if (record.result !== null) {
      return;
    }

    if (record.timer) {
      clearTimeout(record.timer);
    }

    if (record.killTimer) {
      clearTimeout(record.killTimer);
    }

    record.finishedAt = this.options.now();

    const result: ExecResult = {
      type: "exec_result",
      execId: record.execId,
      reason,
      exitCode,
      signal,
      durationMs: Math.max(0, record.finishedAt - record.startedAt),
      outputBytes: record.totalBytes,
      droppedBytes: record.droppedBytes,
    };

    if (error !== undefined) {
      result.error = error.slice(0, MAX_ERROR_MESSAGE_CHARS);
    }

    record.result = result;
    this.emitFrame(result);
    record.settle();
  }

  private replay(record: ExecRecord, fromOffset: number): void {
    for (const chunk of record.chunks) {
      const end = chunk.offset + chunk.bytes;

      if (end <= fromOffset) {
        continue;
      }

      if (chunk.offset >= fromOffset) {
        this.emitFrame({ type: "exec_output", execId: record.execId, stream: chunk.stream, offset: chunk.offset, data: chunk.data });
      } else {
        const skip = fromOffset - chunk.offset;
        const data = Buffer.from(chunk.data, "utf8").subarray(skip).toString("utf8");
        this.emitFrame({ type: "exec_output", execId: record.execId, stream: chunk.stream, offset: fromOffset, data });
      }
    }

    if (record.result) {
      this.emitFrame(record.result);
    }
  }

  private evictFinished(): void {
    const now = this.options.now();

    const finished = [...this.records.values()]
      .filter((record) => record.finishedAt !== null)
      .sort((left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0));

    let excess = finished.length - this.options.maxRetained + 1;

    for (const record of finished) {
      if (excess > 0 || now - (record.finishedAt ?? now) > this.options.retainFinishedMs) {
        this.records.delete(record.execId);
        excess -= 1;
      }
    }
  }
}

/** Splits text into pieces of at most `maxBytes` UTF-8 bytes, never inside a character. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return [text];
  }

  const pieces: string[] = [];
  let start = 0;
  let bytes = 0;

  for (let index = 0; index < text.length; ) {
    const code = text.codePointAt(index) ?? 0;
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    const units = code >= 0x10000 ? 2 : 1;

    if (bytes + width > maxBytes) {
      pieces.push(text.slice(start, index));
      start = index;
      bytes = 0;
    }

    bytes += width;
    index += units;
  }

  pieces.push(text.slice(start));

  return pieces;
}
