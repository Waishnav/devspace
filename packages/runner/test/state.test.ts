import { writeFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo } from "./helpers.ts";

describe("pool state law", () => {
  it("concurrent handoffs never fail on state writes, and every workspace survives a reopen", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }), async (count, writes) => {
        const repo = makeRepo({ "file.txt": "base\n" });

        try {
          const pool = await WorktreePool.open(repo.dir);
          const ids = Array.from({ length: count }, (_, index) => `ws-${index}`);

          await Promise.all(ids.map((workspaceId) => pool.handoffIn({ workspaceId, baseSha: repo.sha, files: [] })));
          await Promise.all(
            ids.map(async (workspaceId, index) => {
              if (writes[index]) await runFileOperation(pool.require(workspaceId), { op: "write", path: "file.txt", content: `${workspaceId}\n` });
            }),
          );
          await Promise.all([...ids.map((workspaceId) => pool.handoffOut(workspaceId)), ...ids.map((workspaceId) => pool.handoffOut(workspaceId))]);

          const reopened = await WorktreePool.open(repo.dir);

          expect((await reopened.summaries()).map((summary) => summary.workspaceId).sort()).toEqual(ids);
        } finally {
          repo.cleanup();
        }
      }),
      { numRuns: 10 },
    );
  }, 120_000);

  it("an unreadable state file is an error, never an empty pool", async () => {
    const repo = makeRepo({ "file.txt": "base\n" });

    try {
      const pool = await WorktreePool.open(repo.dir);
      await pool.handoffIn({ workspaceId: "ws", baseSha: repo.sha, files: [] });

      for (const torn of ["", "{", '{"version":1,"worktrees":', "null", '{"version":2}']) {
        writeFileSync(path.join(repo.dir, ".devspace", "state.json"), torn);
        await expect(WorktreePool.open(repo.dir)).rejects.toThrow(/state/);
      }
    } finally {
      repo.cleanup();
    }
  });
});
