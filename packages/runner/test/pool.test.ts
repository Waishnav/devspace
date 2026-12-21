import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RunnerError } from "../src/errors.ts";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo } from "./helpers.ts";

const MAX = 3;

// `out` is a report the edge acknowledges; `report` is one it never acknowledges.
type Step = { kind: "in" | "write" | "out" | "report"; id: number };

const step: fc.Arbitrary<Step> = fc.record({
  kind: fc.constantFrom("in" as const, "write" as const, "out" as const, "report" as const),
  id: fc.integer({ min: 0, max: 5 }),
});

describe("worktree pool law", () => {
  it("stays within its bound, evicts the least recently used synced worktree, and never loses unsynced changes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
        let clock = 0;
        // A fresh repository per run, so earlier runs' worktrees do not count against the bound.
        const repo = makeRepo({ "file.txt": "base\n" });
        const pool = await WorktreePool.open(repo.dir, { maxWorktrees: MAX, now: () => ++clock });
        const prefix = "ws-";
        // Model: workspace -> { lastUsed, unsynced content or null, whether the edge took it back }.
        const model = new Map<string, { lastUsed: number; dirty: string | null; released: boolean }>();

        for (const { kind, id } of steps) {
          const workspaceId = `${prefix}${id}`;
          const entry = model.get(workspaceId);

          if (kind === "in" && entry && entry.dirty !== null) {
            // The worktree holds the only copy of that write: refused, untouched.
            const result = await pool.handoffIn({ workspaceId, baseSha: repo.sha, files: [] }).catch((error: Error) => error);

            expect(result instanceof RunnerError && result.code).toBe("unsynced_changes");
          } else if (kind === "in") {
            // Only a worktree the edge acknowledged taking back, unchanged since, may be evicted.
            const evictable = [...model.entries()].filter(([key, value]) => key !== workspaceId && value.dirty === null && value.released);
            const full = !entry && model.size >= MAX;
            const result = await pool.handoffIn({ workspaceId, baseSha: repo.sha, files: [] }).catch((error: Error) => error);

            if (full && evictable.length === 0) {
              expect(result instanceof RunnerError && result.code).toBe("pool_full");
              continue;
            }

            expect(result).not.toBeInstanceOf(Error);

            if (full) {
              const [victim] = evictable.sort((left, right) => left[1].lastUsed - right[1].lastUsed);

              if (victim) {
                model.delete(victim[0]);
              }
            }

            model.set(workspaceId, { lastUsed: clock, dirty: null, released: false });
          } else if (entry && kind === "write") {
            const content = `change ${clock}\n`;
            pool.touch(workspaceId);
            await runFileOperation(pool.require(workspaceId), { op: "write", path: "file.txt", content });
            model.set(workspaceId, { lastUsed: clock, dirty: content, released: entry.released });
          } else if (entry && kind === "out") {
            const out = await pool.handoffOut(workspaceId);
            expect(await pool.acknowledge(workspaceId, out.tree)).toBe(true);
            model.set(workspaceId, { lastUsed: clock, dirty: null, released: true });
          } else if (entry && kind === "report") {
            // Reported but never acknowledged: nothing changes.
            await pool.handoffOut(workspaceId);
            model.set(workspaceId, { ...entry, lastUsed: clock });
          }

          // The pool holds exactly the model's workspaces, and every unsynced change is still on disk.
          const present = (await pool.summaries()).map((summary) => summary.workspaceId).filter((key) => key.startsWith(prefix));
          expect(present.sort()).toEqual([...model.keys()].sort());
          expect(present.length).toBeLessThanOrEqual(MAX);

          for (const [key, value] of model) {
            if (value.dirty !== null) {
              const file = path.join(pool.worktreePath(key), "file.txt");
              expect(existsSync(file) && readFileSync(file, "utf8")).toBe(value.dirty);
            }
          }
        }

        repo.cleanup();
      }),
      {
        numRuns: 15,
        // A full pool whose only clean worktree was reported but never acknowledged: nothing may be evicted.
        examples: [[[{ kind: "in", id: 0 }, { kind: "in", id: 1 }, { kind: "in", id: 2 }, { kind: "report", id: 0 }, { kind: "in", id: 3 }]]],
      },
    );
  }, 180_000);
});
