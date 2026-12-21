import {
  encodeRunnerFrame,
  parseRunnerFrame,
  parseServerFrame,
  PING_MESSAGE,
  PONG_MESSAGE,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
} from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const id = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,20}$/);
const sha = fc.stringMatching(/^[0-9a-f]{40}$/);
const relPath = fc.string({ minLength: 1, maxLength: 40 });
const text = fc.string({ maxLength: 200 });
const repository = fc.constant("octo/repo");

const fileOperation = fc.oneof(
  fc.record({ op: fc.constant("read" as const), path: relPath }),
  fc.record({ op: fc.constant("write" as const), path: relPath, content: text }),
  fc.record({
    op: fc.constant("edit" as const),
    path: relPath,
    edits: fc.array(fc.record({ oldText: text, newText: text }), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({ op: fc.constant("list" as const), path: relPath, recursive: fc.boolean() }, { requiredKeys: ["op"] }),
  fc.record(
    {
      op: fc.constant("grep" as const),
      pattern: fc.string({ minLength: 1, maxLength: 20 }),
      path: relPath,
      fixedStrings: fc.boolean(),
      ignoreCase: fc.boolean(),
      maxMatches: fc.integer({ min: 1, max: 200 }),
    },
    { requiredKeys: ["op", "pattern"] },
  ),
);

const serverFrame: fc.Arbitrary<ServerToRunnerFrame> = fc.oneof(
  fc.record({
    type: fc.constant("handoff_in" as const),
    id,
    workspaceId: id,
    repository,
    baseSha: sha,
    files: fc.array(fc.record({ path: relPath, content: fc.option(text, { nil: null }) }), { maxLength: 5 }),
  }),
  fc.record({ type: fc.constant("file_op" as const), id, workspaceId: id, operation: fileOperation }),
  fc.record(
    {
      type: fc.constant("exec_request" as const),
      id,
      execId: id,
      workspaceId: id,
      command: fc.string({ minLength: 1, maxLength: 50 }),
      timeoutMs: fc.integer({ min: 1, max: 600_000 }),
      fromOffset: fc.nat(),
    },
    { requiredKeys: ["type", "id", "execId", "workspaceId", "command"] },
  ),
  fc.record({ type: fc.constant("cancel" as const), execId: id }),
  fc.record({ type: fc.constant("handoff_out" as const), id, workspaceId: id }),
  fc.record({ type: fc.constant("handoff_ack" as const), id, workspaceId: id, tree: sha }),
  fc.record({ type: fc.constant("shutdown" as const), reason: text }, { requiredKeys: ["type"] }),
  fc.constant({ type: "ping" as const }),
  fc.constant({ type: "pong" as const }),
);

const change = fc.constantFrom("added" as const, "modified" as const, "deleted" as const);

const resultBody = fc.oneof(
  fc.record({ kind: fc.constant("handoff_in" as const), workspaceId: id, created: fc.boolean(), applied: fc.nat() }),
  fc.record({ kind: fc.constant("read" as const), path: text, content: text, bytes: fc.nat() }),
  fc.record({ kind: fc.constant("write" as const), path: text, bytes: fc.nat() }),
  fc.record({ kind: fc.constant("edit" as const), path: text, appliedCount: fc.nat() }),
  fc.record({
    kind: fc.constant("list" as const),
    entries: fc.array(fc.record({ path: text, type: fc.constantFrom("file" as const, "dir" as const, "symlink" as const), size: fc.nat() })),
    truncated: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("grep" as const),
    matches: fc.array(fc.record({ path: text, line: fc.integer({ min: 1 }), text })),
    truncated: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("exec_started" as const), execId: id, resumed: fc.boolean() }),
  fc.record({ kind: fc.constant("handoff_ack" as const), workspaceId: id, released: fc.boolean() }),
  fc.record({
    kind: fc.constant("handoff_out" as const),
    workspaceId: id,
    baseSha: sha,
    tree: sha,
    files: fc.array(fc.record({ path: text, change, content: fc.option(text, { nil: null }) })),
    skipped: fc.array(
      fc.record(
        {
          path: text,
          change,
          reason: fc.constantFrom(
            "file_too_large" as const,
            "handoff_too_large" as const,
            "too_many_files" as const,
            "binary" as const,
            "unsupported_type" as const,
          ),
          bytes: fc.nat(),
        },
        { requiredKeys: ["path", "change", "reason"] },
      ),
    ),
    totalBytes: fc.nat(),
  }),
);

const runnerFrame: fc.Arbitrary<RunnerToServerFrame> = fc.oneof(
  fc.record({
    type: fc.constant("hello" as const),
    protocolVersion: fc.constant(1 as const),
    runnerVersion: fc.constant("2.0.0"),
    codespaceName: fc.string({ minLength: 1, maxLength: 30 }),
    repository,
    worktrees: fc.array(fc.record({ workspaceId: id, baseSha: sha, handedOut: fc.boolean(), lastUsedAt: fc.nat() })),
    runningExecIds: fc.array(id),
  }),
  fc.record({
    type: fc.constant("exec_output" as const),
    execId: id,
    stream: fc.constantFrom("stdout" as const, "stderr" as const),
    offset: fc.nat(),
    data: text,
  }),
  fc.record(
    {
      type: fc.constant("exec_result" as const),
      execId: id,
      reason: fc.constantFrom("exited" as const, "timeout" as const, "cancelled" as const, "spawn_failed" as const),
      exitCode: fc.option(fc.integer({ min: -255, max: 255 }), { nil: null }),
      signal: fc.option(fc.constantFrom("SIGTERM", "SIGKILL"), { nil: null }),
      durationMs: fc.nat(),
      outputBytes: fc.nat(),
      droppedBytes: fc.nat(),
      error: text,
    },
    { requiredKeys: ["type", "execId", "reason", "exitCode", "signal", "durationMs", "outputBytes", "droppedBytes"] },
  ),
  fc.record({ type: fc.constant("result" as const), id, ok: fc.constant(true as const), body: resultBody }),
  fc.record({
    type: fc.constant("result" as const),
    id,
    ok: fc.constant(false as const),
    error: fc.record({
      code: fc.constantFrom("invalid_frame" as const, "unknown_workspace" as const, "pool_full" as const, "internal" as const),
      message: text,
    }),
  }),
  fc.constant({ type: "ping" as const }),
  fc.constant({ type: "pong" as const }),
);

describe("runner protocol", () => {
  it("round-trips every server-to-runner frame through encode and parse", () => {
    fc.assert(
      fc.property(serverFrame, (frame) => {
        expect(parseServerFrame(encodeRunnerFrame(frame))).toEqual({ ok: true, frame });
      }),
      { numRuns: 500 },
    );
  });

  it("round-trips every runner-to-server frame through encode and parse", () => {
    fc.assert(
      fc.property(runnerFrame, (frame) => {
        expect(parseRunnerFrame(encodeRunnerFrame(frame))).toEqual({ ok: true, frame });
      }),
      { numRuns: 500 },
    );
  });

  it("rejects malformed input without throwing", () => {
    const malformed = fc.oneof(
      fc.string(),
      fc.json(),
      fc.anything().map((value) => JSON.stringify(value) ?? "undefined"),
      // Valid frames with one field broken.
      fc.tuple(serverFrame, fc.string(), fc.anything()).map(([frame, key, value]) => JSON.stringify({ ...frame, [key || "type"]: value })),
    );

    fc.assert(
      fc.property(malformed, (raw) => {
        const server = parseServerFrame(raw);
        const runner = parseRunnerFrame(raw);

        // Either it is a genuinely valid frame, which is then stable under re-encoding, or it is refused with a reason.
        if (server.ok) {
          expect(parseServerFrame(encodeRunnerFrame(server.frame))).toEqual(server);
        } else {
          expect(server.error.length).toBeGreaterThan(0);
        }

        if (runner.ok) {
          expect(parseRunnerFrame(encodeRunnerFrame(runner.frame))).toEqual(runner);
        } else {
          expect(runner.error.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("serializes heartbeats to the exact strings Cloudflare auto-responds to", () => {
    expect(encodeRunnerFrame({ type: "ping" })).toBe(PING_MESSAGE);
    expect(encodeRunnerFrame({ type: "pong" })).toBe(PONG_MESSAGE);
  });
});
