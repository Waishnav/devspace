import { execFileSync } from "node:child_process";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo, type TempRepo } from "./helpers.ts";

const AUTOCRLF = ["false", "true", "input"] as const;
const ATTRIBUTES = [null, "* text=auto\n", "*.txt text eol=crlf\n", "* text eol=lf\n"] as const;

// Text with every line-ending shape git might normalize.
const text = fc.array(fc.constantFrom("a", "b", " ", "é", "\n", "\r\n", "\r"), { maxLength: 30 }).map((parts) => parts.join(""));

describe("handoff_out byte law", () => {
  const repos: { repo: TempRepo; pool: WorktreePool; label: string }[] = [];
  let run = 0;

  beforeAll(async () => {
    for (const autocrlf of AUTOCRLF) {
      for (const attributes of ATTRIBUTES) {
        const repo = makeRepo(attributes === null ? { "base.txt": "base\n" } : { "base.txt": "base\n", ".gitattributes": attributes });
        execFileSync("git", ["config", "core.autocrlf", autocrlf], { cwd: repo.dir });
        repos.push({ repo, pool: await WorktreePool.open(repo.dir, { maxWorktrees: 1000 }), label: `autocrlf=${autocrlf} attributes=${JSON.stringify(attributes)}` });
      }
    }
  });

  afterAll(() => {
    for (const { repo } of repos) repo.cleanup();
  });

  it("returns exactly the bytes written, under any autocrlf or .gitattributes setting", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: AUTOCRLF.length * ATTRIBUTES.length - 1 }), text, text, text, async (index, written, fromEdge, edited) => {
        const target = repos[index];

        if (!target) return;

        const workspaceId = `ws-${run++}`;
        await target.pool.handoffIn({ workspaceId, baseSha: target.repo.sha, files: [{ path: "edge.txt", content: fromEdge }] });
        const worktree = target.pool.require(workspaceId);
        await runFileOperation(worktree, { op: "write", path: "win.txt", content: written });
        await runFileOperation(worktree, { op: "write", path: "edge.txt", content: edited });

        const out = await target.pool.handoffOut(workspaceId);

        const expected = [
          ...(edited === fromEdge ? [] : [{ path: "edge.txt", change: "modified", content: edited }]),
          { path: "win.txt", change: "added", content: written },
        ];

        expect(out.skipped, target.label).toEqual([]);
        expect(out.files, target.label).toEqual(expected);
      }),
      { numRuns: 120 },
    );
  }, 240_000);
});
