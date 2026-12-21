import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileOperation } from "@devspace/core";
import { runFileOperation } from "../src/files.ts";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo, tempDir, type TempRepo } from "./helpers.ts";

const SECRET = "OUTSIDE-SECRET";

describe("containment law", () => {
  let repo: TempRepo;
  let outside: string;
  let worktree: string;
  let snapshotOutside: () => string;

  beforeAll(async () => {
    repo = makeRepo({ "inside.txt": "inside\n", "dir/nested.txt": "nested\n" });
    outside = tempDir("outside");
    writeFileSync(path.join(outside, "secret.txt"), `${SECRET}\n`);
    mkdirSync(path.join(outside, "sub"));
    writeFileSync(path.join(outside, "sub", "secret.txt"), `${SECRET}\n`);

    const pool = await WorktreePool.open(repo.dir);
    await pool.handoffIn({ workspaceId: "ws", baseSha: repo.sha, files: [] });
    worktree = pool.require("ws");
    // Escape hatches a command could plant inside the worktree.
    symlinkSync(outside, path.join(worktree, "link"));
    symlinkSync(path.join(outside, "secret.txt"), path.join(worktree, "file-link"));
    symlinkSync(path.join(outside, "planted.txt"), path.join(worktree, "dangling"));
    symlinkSync("../../../..", path.join(worktree, "dir", "up"));

    snapshotOutside = () => {
      const walk = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? walk(path.join(dir, entry.name))
            : [`${path.join(dir, entry.name)}=${readFileSync(path.join(dir, entry.name), "utf8")}`],
        );

      return walk(outside).sort().join("\n");
    };
  });

  afterAll(() => {
    repo.cleanup();
    rmSync(outside, { recursive: true, force: true });
  });

  const segment = fc.constantFrom(
    "..",
    ".",
    "",
    "link",
    "file-link",
    "dangling",
    "dir",
    "up",
    ".git",
    ".GIT",
    "secret.txt",
    "sub",
    "planted.txt",
    "inside.txt",
    "%2e%2e",
    "~",
    "..\\..",
    "\0",
  );

  const spelling = fc
    .tuple(fc.constantFrom("", "/", "//", "\\", "./"), fc.array(segment, { minLength: 1, maxLength: 6 }), fc.constantFrom("/", "\\"))
    .map(([prefix, segments, separator]) => prefix + segments.join(separator))
    .filter((value) => value.length > 0);

  const absoluteSpelling = fc.constantFrom("secret.txt", "sub/secret.txt", "planted.txt").map((file) => `${outside}/${file}`);

  it("no path, however spelled, reads or writes outside the worktree", async () => {
    const before = snapshotOutside();

    await fc.assert(
      fc.asyncProperty(fc.oneof(spelling, absoluteSpelling), fc.constantFrom("read", "write", "edit", "list", "grep"), async (requested, op) => {
        const operations: Record<typeof op, FileOperation> = {
          read: { op: "read", path: requested },
          write: { op: "write", path: requested, content: "PWNED\n" },
          edit: { op: "edit", path: requested, edits: [{ oldText: SECRET, newText: "PWNED" }] },
          list: { op: "list", path: requested, recursive: true },
          grep: { op: "grep", path: requested, pattern: SECRET, fixedStrings: true },
        };

        const result = await runFileOperation(worktree, operations[op]).catch((error: Error) => error);

        if (!(result instanceof Error)) {
          expect(JSON.stringify(result)).not.toContain(SECRET);
        }

        expect(snapshotOutside()).toBe(before);
      }),
      { numRuns: 600 },
    );
  }, 120_000);
});
