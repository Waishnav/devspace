import {
  encodeRunnerFrame,
  MAX_EXEC_OUTPUT_CHUNK_BYTES,
  MAX_RUNNER_FRAME_CHARS,
  parseRunnerFrame,
  utf8ByteLength,
} from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ExecManager, splitUtf8, type ExecFrame } from "../src/exec.ts";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo } from "./helpers.ts";

describe("bounded frames", () => {
  it("splits any text into pieces within the byte bound that join back exactly", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 400 }), fc.integer({ min: 4, max: 64 }), (text, maxBytes) => {
        const pieces = splitUtf8(text, maxBytes);

        expect(pieces.join("")).toBe(text);

        for (const piece of pieces) {
          expect(utf8ByteLength(piece)).toBeLessThanOrEqual(maxBytes);
        }
      }),
    );
  });

  it("emits only exec_output frames the protocol accepts, carrying the output exactly", async () => {
    const frames: ExecFrame[] = [];
    let finished!: () => void;

    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });

    const manager = new ExecManager({
      env: process.env,
      emit: (frame) => {
        frames.push(frame);

        if (frame.type === "exec_result") finished();
      },
    });

    // 1.5 MiB in one write: a single chunk would exceed the bound.
    manager.start({ execId: "big", workspaceId: "ws", cwd: process.cwd(), command: "head -c 1572864 /dev/zero | tr '\\0' 'a'" });
    await done;

    const outputs = frames.filter((frame) => frame.type === "exec_output");
    expect(outputs.length).toBeGreaterThan(1);

    for (const frame of outputs) {
      expect(parseRunnerFrame(encodeRunnerFrame(frame)).ok).toBe(true);
      expect(utf8ByteLength(frame.data)).toBeLessThanOrEqual(MAX_EXEC_OUTPUT_CHUNK_BYTES);
    }

    expect(outputs.map((frame) => frame.data).join("")).toBe("a".repeat(1572864));
  });

  it("refuses an oversized exec_output and any frame past the ceiling", () => {
    const big = encodeRunnerFrame({ type: "exec_output", execId: "x", stream: "stdout", offset: 0, data: "a".repeat(MAX_EXEC_OUTPUT_CHUNK_BYTES + 1) });
    expect(parseRunnerFrame(big).ok).toBe(false);
    expect(parseRunnerFrame(" ".repeat(MAX_RUNNER_FRAME_CHARS + 1)).ok).toBe(false);
  });
});

describe("discarding a deleted workspace", () => {
  it("removes the worktree even with unsynced work, and only then", async () => {
    const repo = makeRepo({ "file.txt": "base\n" });
    const pool = await WorktreePool.open(repo.dir, { maxWorktrees: 3 });
    await pool.handoffIn({ workspaceId: "ws-1", baseSha: repo.sha, files: [] });
    await runFileOperation(pool.require("ws-1"), { op: "write", path: "file.txt", content: "unsynced\n" });

    expect(await pool.discard("ws-1")).toBe(true);
    expect((await pool.summaries()).map((summary) => summary.workspaceId)).toEqual([]);
    expect(() => pool.require("ws-1")).toThrow();
    expect(await pool.discard("ws-1")).toBe(false);
    repo.cleanup();
  });
});
