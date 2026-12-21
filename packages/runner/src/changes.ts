import { spawn } from "node:child_process";
import { copyFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  MAX_HANDOFF_BYTES,
  MAX_HANDOFF_FILES,
  MAX_WORKSPACE_FILE_BYTES,
  type HandoffOutFile,
  type SkippedFile,
} from "@devspace/core";
import { git, gitText } from "./git.ts";

/**
 * Hashes the worktree's current non-ignored files (tracked and untracked)
 * into a tree object without touching HEAD, the branch, or the real index:
 * the user's `git status` inside the Codespace stays exactly as they left it.
 * Starting from a copy of the real index keeps git's stat cache, so only
 * changed files are rehashed.
 */
export async function snapshotTree(worktree: string): Promise<string> {
  const realIndex = path.resolve(worktree, await gitText(["rev-parse", "--git-path", "index"], { cwd: worktree }));
  const tempIndex = `${realIndex}.devspace-${randomUUID()}`;

  try {
    await copyFile(realIndex, tempIndex).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
    const env = { GIT_INDEX_FILE: tempIndex };
    await git(["add", "--all"], { cwd: worktree, env });

    return await gitText(["write-tree"], { cwd: worktree, env });
  } finally {
    await rm(tempIndex, { force: true });
  }
}

type ChangeKind = HandoffOutFile["change"];

interface RawChange {
  readonly path: string;
  readonly change: ChangeKind;
  readonly mode: string;
  readonly sha: string;
}

const NULL_SHA = /^0+$/;

async function diffTrees(worktree: string, from: string, to: string): Promise<RawChange[]> {
  const { stdout } = await git(["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to], { cwd: worktree });
  const fields = stdout.toString("utf8").split("\0");
  const changes: RawChange[] = [];

  // `--raw -z` emits ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0".
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index];
    const filePath = fields[index + 1];

    if (!header?.startsWith(":") || filePath === undefined) {
      continue;
    }

    const [, dstMode = "", , dstSha = "", status = ""] = header.slice(1).split(" ");
    const change: ChangeKind = status.startsWith("A") ? "added" : status.startsWith("D") ? "deleted" : "modified";
    changes.push({ path: filePath, change, mode: dstMode, sha: NULL_SHA.test(dstSha) ? "" : dstSha });
  }

  return changes.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

interface BlobBatchEntry {
  readonly size: number;
  readonly content?: Buffer;
}

// One `git cat-file` process for all blobs instead of one per file.
function catFileBatch(worktree: string, shas: ReadonlyArray<string>, withContent: boolean): Promise<Map<string, BlobBatchEntry>> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", withContent ? "--batch" : "--batch-check"], {
      cwd: worktree,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git cat-file failed (${code}): ${stderr.trim()}`));

        return;
      }

      const out = Buffer.concat(chunks);
      const entries = new Map<string, BlobBatchEntry>();
      let cursor = 0;

      while (cursor < out.length) {
        const newline = out.indexOf(0x0a, cursor);
        const header = out.subarray(cursor, newline).toString("utf8");
        const [sha = "", , sizeText = "0"] = header.split(" ");
        const size = Number(sizeText);
        cursor = newline + 1;

        if (withContent) {
          entries.set(sha, { size, content: out.subarray(cursor, cursor + size) });
          cursor += size + 1;
        } else {
          entries.set(sha, { size });
        }
      }

      resolve(entries);
    });
    child.stdin.end(shas.length === 0 ? "" : `${shas.join("\n")}\n`);
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeText(content: Buffer): string | null {
  if (content.subarray(0, 8000).includes(0)) {
    return null;
  }

  try {
    return utf8.decode(content);
  } catch {
    return null;
  }
}

export interface CapturedChanges {
  readonly files: HandoffOutFile[];
  readonly skipped: SkippedFile[];
  readonly totalBytes: number;
  /** The tree the capture was taken from. */
  readonly tree: string;
}

/**
 * Files changed between `baselineTree` and the worktree now, under the
 * handoff ceilings. Every change is either carried in `files` or reported in
 * `skipped`, in path order; nothing is dropped silently.
 */
export async function captureChanges(worktree: string, baselineTree: string): Promise<CapturedChanges> {
  const tree = await snapshotTree(worktree);
  const raw = await diffTrees(worktree, baselineTree, tree);
  const blobShas = raw.filter((entry) => entry.change !== "deleted" && entry.mode.startsWith("100")).map((entry) => entry.sha);
  const sizes = await catFileBatch(worktree, blobShas, false);
  const files: HandoffOutFile[] = [];
  const skipped: SkippedFile[] = [];
  const toFetch = new Map<string, string>();
  let totalBytes = 0;
  let carried = 0;

  for (const entry of raw) {
    if (carried >= MAX_HANDOFF_FILES) {
      skipped.push({ path: entry.path, change: entry.change, reason: "too_many_files" });
      continue;
    }

    if (entry.change === "deleted") {
      files.push({ path: entry.path, change: "deleted", content: null });
      carried += 1;
      continue;
    }

    // Symlinks (120000) and submodules (160000) have no text form on the edge.
    if (!entry.mode.startsWith("100")) {
      skipped.push({ path: entry.path, change: entry.change, reason: "unsupported_type" });
      continue;
    }

    const size = sizes.get(entry.sha)?.size ?? 0;

    if (size > MAX_WORKSPACE_FILE_BYTES) {
      skipped.push({ path: entry.path, change: entry.change, reason: "file_too_large", bytes: size });
      continue;
    }

    if (totalBytes + size > MAX_HANDOFF_BYTES) {
      skipped.push({ path: entry.path, change: entry.change, reason: "handoff_too_large", bytes: size });
      continue;
    }

    totalBytes += size;
    carried += 1;
    toFetch.set(entry.path, entry.sha);
    files.push({ path: entry.path, change: entry.change, content: "" });
  }

  const blobs = await catFileBatch(worktree, [...new Set(toFetch.values())], true);
  const result: HandoffOutFile[] = [];

  for (const file of files) {
    if (file.content === null) {
      result.push(file);
      continue;
    }

    const blob = blobs.get(toFetch.get(file.path) ?? "");
    const text = decodeText(blob?.content ?? Buffer.alloc(0));

    if (text === null) {
      const bytes = blob?.size ?? 0;
      totalBytes -= bytes;
      skipped.push({ path: file.path, change: file.change, reason: "binary", bytes });
      continue;
    }

    result.push({ ...file, content: text });
  }

  skipped.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  return { files: result, skipped, totalBytes, tree };
}
