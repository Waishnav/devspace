import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { normalizeWorkspacePath } from "@devspace/core";
import { Effect } from "effect";

export class ContainmentError extends Error {
  readonly requestedPath: string;

  constructor(requestedPath: string, message: string) {
    super(message);
    this.requestedPath = requestedPath;
  }
}

export interface ContainedPath {
  /** Normalized workspace-relative path, with `/` separators. */
  readonly relative: string;
  readonly absolute: string;
}

/**
 * Resolves a workspace-relative path inside `root`, refusing anything that
 * could reach outside it: `..` segments, the worktree's `.git` link, and
 * symlinks (in any existing ancestor or the target itself) whose real path
 * leaves the worktree. Normalization is shared with the edge so both sides
 * accept the same spellings.
 */
export async function resolveContained(root: string, requested: string): Promise<ContainedPath> {
  const relative = normalizeContainedPath(requested);
  const realRoot = await realpath(root);
  const absolute = path.join(realRoot, ...relative.split("/"));
  await assertRealPathInside(realRoot, absolute, requested);

  return { relative, absolute };
}

/** The spelling half of containment, which needs no filesystem: returns the normalized relative path. */
export function normalizeContainedPath(requested: string): string {
  const normalized = Effect.runSyncExit(normalizeWorkspacePath(requested));

  if (normalized._tag === "Failure") {
    throw new ContainmentError(requested, `Path is outside the worktree: "${requested}"`);
  }

  const relative = normalized.value;

  if (relative.includes("\0") || relative.split("/").some((segment) => segment.toLowerCase() === ".git")) {
    throw new ContainmentError(requested, `Path is outside the worktree: "${requested}"`);
  }

  return relative;
}

/** The worktree root itself, for whole-tree list and grep. */
export async function resolveContainedOrRoot(root: string, requested: string | undefined): Promise<ContainedPath> {
  if (requested === undefined || requested.replace(/[\\/.]/g, "") === "") {
    return { relative: "", absolute: await realpath(root) };
  }

  return resolveContained(root, requested);
}

// Walks up from the target to its deepest existing ancestor and checks that
// ancestor's real path. This is a check-then-act guard: a command running in
// the same worktree could swap a directory for a symlink in between, which is
// acceptable because commands already run with the user's full authority.
// A missing target is fine (writes create it), but the directory it would
// land in must really be inside the worktree.
async function assertRealPathInside(realRoot: string, absolute: string, requested: string): Promise<void> {
  let probe = absolute;

  for (;;) {
    try {
      const real = await realpath(probe);

      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new ContainmentError(requested, `Path resolves outside the worktree: "${requested}"`);
      }

      return;
    } catch (error) {
      if (error instanceof ContainmentError) {
        throw error;
      }

      // SAFETY: realpath rejects with a Node ErrnoException; anything else was rethrown above or has no `code`.
      const code = (error as NodeJS.ErrnoException).code;

      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }

      // A dangling symlink has no real path, but writing through it would
      // create its (possibly outside) target.
      if (await lstat(probe).then((stats) => stats.isSymbolicLink(), () => false)) {
        throw new ContainmentError(requested, `Path is a dangling symlink: "${requested}"`);
      }
    }

    const parent = path.dirname(probe);

    if (parent === probe) {
      throw new ContainmentError(requested, `Path resolves outside the worktree: "${requested}"`);
    }

    probe = parent;
  }
}
