import { rm } from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo, type TempRepo } from "./helpers.ts";

// Paths are drawn from a small fixed set so operations collide often, and no
// path is a directory prefix of another file.
const PATHS = ["README.md", "src/a.ts", "src/b.ts", "docs/guide.md", "new.txt"] as const;
const IGNORED = "build/out.log";

const BASE = {
  ".gitignore": "build/\n",
  "README.md": "# fixture\n",
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
};

type Model = Map<string, string>;

const content = fc.string({ maxLength: 40 }).map((value) => `${value}\n`);

type Op =
  | { kind: "write"; path: string; content: string }
  | { kind: "edit"; path: string; suffix: string }
  | { kind: "delete"; path: string }
  | { kind: "ignored"; content: string };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("write" as const), path: fc.constantFrom(...PATHS), content }),
  fc.record({ kind: fc.constant("edit" as const), path: fc.constantFrom(...PATHS), suffix: fc.string({ minLength: 1, maxLength: 10 }) }),
  fc.record({ kind: fc.constant("delete" as const), path: fc.constantFrom(...PATHS) }),
  fc.record({ kind: fc.constant("ignored" as const), content }),
);

// The edge's dirty files at wake: a write or deletion per path, or untouched.
const handoffFiles = fc.dictionary(fc.constantFrom(...PATHS), fc.option(content, { nil: null }), { maxKeys: 4 });

function diffModels(before: Model, after: Model) {
  const changes: { path: string; change: string; content: string | null }[] = [];

  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(file);
    const now = after.get(file);

    if (was === now) {
      continue;
    }

    changes.push({
      path: file,
      change: was === undefined ? "added" : now === undefined ? "deleted" : "modified",
      content: now ?? null,
    });
  }

  return changes.sort((left, right) => (left.path < right.path ? -1 : 1));
}

describe("handoff model law", () => {
  let repo: TempRepo;
  let pool: WorktreePool;
  let run = 0;

  beforeAll(async () => {
    repo = makeRepo(BASE);
    pool = await WorktreePool.open(repo.dir, { maxWorktrees: 100 });
  });

  afterAll(() => repo.cleanup());

  it("handoff_out reports exactly the diff an in-memory model predicts", async () => {
    await fc.assert(
      fc.asyncProperty(handoffFiles, fc.array(op, { maxLength: 8 }), async (dirty, ops) => {
        const workspaceId = `ws-${run++}`;
        const model: Model = new Map(Object.entries(BASE));
        const files = Object.entries(dirty).map(([file, value]) => ({ path: file, content: value }));

        for (const file of files) {
          if (file.content === null) model.delete(file.path);
          else model.set(file.path, file.content);
        }

        await pool.handoffIn({ workspaceId, baseSha: repo.sha, files });
        const worktree = pool.require(workspaceId);
        const atWake: Model = new Map(model);

        for (const step of ops) {
          switch (step.kind) {
            case "write":
              await runFileOperation(worktree, { op: "write", path: step.path, content: step.content });
              model.set(step.path, step.content);
              break;
            case "edit": {
              const current = model.get(step.path);

              // An edit whose old_text is the whole file is unique by construction.
              if (current === undefined || current.length === 0) break;
              await runFileOperation(worktree, {
                op: "edit",
                path: step.path,
                edits: [{ oldText: current, newText: current + step.suffix }],
              });
              model.set(step.path, current + step.suffix);
              break;
            }

            case "delete":
              await rm(path.join(worktree, step.path), { force: true });
              model.delete(step.path);
              break;
            case "ignored":
              // Ignored output never leaves the Codespace.
              await runFileOperation(worktree, { op: "write", path: IGNORED, content: step.content });
              break;
          }
        }

        const out = await pool.handoffOut(workspaceId);
        expect(out.skipped).toEqual([]);
        expect(out.files).toEqual(diffModels(atWake, model));
        // A complete handoff leaves nothing that pruning could lose.
        expect(await pool.isSynced(workspaceId)).toBe(true);
      }),
      { numRuns: 30 },
    );
  }, 120_000);
});
