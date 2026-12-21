import { rm } from "node:fs/promises";
import path from "node:path";
import { MAX_WORKSPACE_FILE_BYTES } from "@devspace/core";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RunnerError } from "../src/errors.ts";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo, type TempRepo } from "./helpers.ts";

// Paths are drawn from a small fixed set so operations collide often, and no
// path is a directory prefix of another file. `ignored/` matches .gitignore.
const PATHS = ["README.md", "src/a.ts", "src/b.ts", "new.txt", "ignored/edge.txt", "ignored/other.txt"] as const;
const BIG = "big.txt";
const ALL_PATHS = [...PATHS, BIG];

const BASE = {
  ".gitignore": "ignored/\n",
  "README.md": "# fixture\n",
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
};

type Files = Map<string, string>;

type Dirty = Record<string, string | null>;

const content = fc.string({ maxLength: 40 }).map((value) => `${value}\n`);

type Op =
  | { kind: "write"; path: string; content: string }
  | { kind: "edit"; path: string; suffix: string }
  | { kind: "delete"; path: string }
  | { kind: "big"; fill: string }
  | { kind: "out" }
  /** The edge acknowledges the last report's tree (it took everything that report carried). */
  | { kind: "ack" }
  | { kind: "in"; dirty: Dirty };

// The edge's dirty files at a wake: a write or deletion per path, or untouched.
const dirtyFiles = fc.dictionary(fc.constantFrom(...PATHS), fc.option(content, { nil: null }), { maxKeys: 4 });

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("write" as const), path: fc.constantFrom(...PATHS), content }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("edit" as const), path: fc.constantFrom(...PATHS), suffix: fc.string({ minLength: 1, maxLength: 10 }) }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("delete" as const), path: fc.constantFrom(...ALL_PATHS) }) },
  // A file over the per-file ceiling forces a partial handoff_out.
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("big" as const), fill: fc.constantFrom("x", "y") }) },
  { weight: 2, arbitrary: fc.constant({ kind: "out" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "ack" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("in" as const), dirty: dirtyFiles }) },
);

function sameFiles(left: Files, right: Files): boolean {
  return left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
}

function diffFiles(before: Files, after: Files) {
  const changes: { path: string; change: string; content: string | null }[] = [];

  for (const file of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(file);
    const now = after.get(file);

    if (was !== now) {
      changes.push({ path: file, change: was === undefined ? "added" : now === undefined ? "deleted" : "modified", content: now ?? null });
    }
  }

  return changes.sort((left, right) => (left.path < right.path ? -1 : 1));
}

/**
 * The model: the worktree's files, which paths the edge sent at the last
 * handoff_in, and the views the edge holds. A path is part of the handoff
 * view when it is not ignored, or when the edge sent it.
 */
class Model {
  files: Files = new Map(Object.entries(BASE));
  edgePaths = new Set<string>();
  atWake: Files = new Map();
  /** What the edge confirmed it holds: the handed-in view, or the last acknowledged report. */
  synced: Files = new Map();
  /** The last report, if it was complete and is still waiting for its acknowledgement. */
  reported: Files | null = null;
  lastTree: string | null = null;

  view(edgePaths = this.edgePaths): Files {
    return new Map([...this.files].filter(([file]) => !file.startsWith("ignored/") || edgePaths.has(file)));
  }

  /** What handoff_in leaves behind: base, ignored files kept, the edge's files applied. */
  afterHandoffIn(dirty: Dirty): Files {
    const next: Files = new Map(Object.entries(BASE));

    for (const [file, value] of this.files) {
      if (file.startsWith("ignored/")) next.set(file, value);
    }

    for (const [file, value] of Object.entries(dirty)) {
      if (value === null) next.delete(file);
      else next.set(file, value);
    }

    return next;
  }

  acceptHandoffIn(dirty: Dirty): void {
    this.files = this.afterHandoffIn(dirty);
    this.edgePaths = new Set(Object.keys(dirty));
    this.atWake = this.view();
    this.synced = this.atWake;
    this.reported = null;
  }
}

describe("handoff model law", () => {
  let repo: TempRepo;
  let pool: WorktreePool;
  let run = 0;

  beforeAll(async () => {
    repo = makeRepo(BASE);
    pool = await WorktreePool.open(repo.dir, { maxWorktrees: 1000 });
  });

  afterAll(() => repo.cleanup());

  it("handoff_out reports exactly the model's diff, and handoff_in never overwrites unsynced work", async () => {
    await fc.assert(
      fc.asyncProperty(dirtyFiles, fc.array(op, { maxLength: 10 }), async (initial, ops) => {
        const workspaceId = `ws-${run++}`;
        const model = new Model();
        const toFiles = (dirty: Dirty) => Object.entries(dirty).map(([file, value]) => ({ path: file, content: value }));

        await pool.handoffIn({ workspaceId, baseSha: repo.sha, files: toFiles(initial) });
        model.acceptHandoffIn(initial);
        const worktree = pool.require(workspaceId);

        for (const step of ops) {
          switch (step.kind) {
            case "write":
              await runFileOperation(worktree, { op: "write", path: step.path, content: step.content });
              model.files.set(step.path, step.content);
              break;
            case "edit": {
              const current = model.files.get(step.path);

              // An edit whose old_text is the whole file is unique by construction.
              if (current === undefined || current.length === 0) break;

              await runFileOperation(worktree, { op: "edit", path: step.path, edits: [{ oldText: current, newText: current + step.suffix }] });
              model.files.set(step.path, current + step.suffix);
              break;
            }

            case "delete":
              await rm(path.join(worktree, step.path), { force: true });
              model.files.delete(step.path);
              break;
            case "big": {
              const big = step.fill.repeat(MAX_WORKSPACE_FILE_BYTES + 1);
              await runFileOperation(worktree, { op: "write", path: BIG, content: big });
              model.files.set(BIG, big);
              break;
            }

            case "out": {
              const expected = diffFiles(model.atWake, model.view());
              const tooBig = (change: { content: string | null }) => (change.content?.length ?? 0) > MAX_WORKSPACE_FILE_BYTES;
              const out = await pool.handoffOut(workspaceId);

              expect(out.files).toEqual(expected.filter((change) => !tooBig(change)));
              expect(out.skipped.map((skip) => skip.path)).toEqual(expected.filter(tooBig).map((change) => change.path));

              // Reporting alone never makes the worktree synced: only the edge's acknowledgement does.
              model.reported = out.skipped.length === 0 ? model.view() : null;
              model.lastTree = out.tree;
              break;
            }

            case "ack": {
              if (model.lastTree === null) break;

              const released = await pool.acknowledge(workspaceId, model.lastTree);

              // Only the last complete report can be acknowledged, and only once. Changes made
              // after it stay unsynced because `synced` is the reported view, not the current one.
              expect(released).toBe(model.reported !== null);

              if (model.reported !== null) {
                model.synced = model.reported;
                model.reported = null;
              }

              break;
            }

            case "in": {
              const synced = sameFiles(model.view(), model.synced);
              const alreadyThere = sameFiles(model.view(), new Map([...model.afterHandoffIn(step.dirty)].filter(([file]) => !file.startsWith("ignored/") || file in step.dirty)));
              const result = await pool.handoffIn({ workspaceId, baseSha: repo.sha, files: toFiles(step.dirty) }).catch((error: Error) => error);

              if (synced || alreadyThere) {
                expect(result).not.toBeInstanceOf(Error);
                model.acceptHandoffIn(step.dirty);
              } else {
                // Refused, and nothing was touched.
                expect(result instanceof RunnerError && result.code).toBe("unsynced_changes");
              }

              break;
            }
          }
        }

        // The worktree on disk is the model's file set.
        for (const file of ALL_PATHS) {
          const expected = model.files.get(file);
          const read = await runFileOperation(worktree, { op: "list", path: file }).catch(() => null);

          expect(read !== null, file).toBe(expected !== undefined);

          if (expected !== undefined && expected.length <= MAX_WORKSPACE_FILE_BYTES) {
            const body = await runFileOperation(worktree, { op: "read", path: file });

            expect(body.kind === "read" && body.content, file).toBe(expected);
          }
        }
      }),
      { numRuns: 40 },
    );
  }, 240_000);
});
