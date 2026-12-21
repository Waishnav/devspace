import { spawn } from "node:child_process";
import { copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  MAX_HANDOFF_BYTES,
  MAX_HANDOFF_FILES,
  MAX_SKIPPED_REPORTED,
  MAX_WORKSPACE_FILE_BYTES,
  type HandoffOutFile,
  type SkippedFile,
} from "@devspace/core";
import { git, gitText } from "./git.ts";

// The handoff carries working-tree bytes, so snapshots hash files exactly as
// they are on disk: no autocrlf, no .gitattributes eol/text/filter rules.
// `GIT_ATTR_SOURCE` (git 2.42+) points attribute lookup at the empty tree.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const RAW_BYTES = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "core.attributesFile=/dev/null"];

export interface SnapshotInput {
  readonly worktree: string;
  /**
   * The workspace's private index. It keeps git's stat cache between
   * snapshots (so unchanged files are not rehashed) without touching the
   * user's own index, HEAD or branch.
   */
  readonly indexFile: string;
  /** Paths the edge sent at handoff_in: included even when .gitignore matches them. */
  readonly edgePaths: ReadonlyArray<string>;
}

/**
 * Hashes the worktree's files into a tree object: everything tracked in the
 * private index, every non-ignored untracked file, and every edge path that
 * exists. A missing private index starts from HEAD, so committed files that
 * a later .gitignore matches still count.
 */
export async function snapshotTree(input: SnapshotInput): Promise<string> {
  const tempIndex = `${input.indexFile}.${randomUUID()}.tmp`;
  const env = { GIT_INDEX_FILE: tempIndex, GIT_ATTR_SOURCE: EMPTY_TREE, GIT_LITERAL_PATHSPECS: "1" };
  const cwd = input.worktree;

  try {
    await mkdir(path.dirname(tempIndex), { recursive: true });

    const seeded = await copyFile(input.indexFile, tempIndex).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;

        return false;
      },
    );

    if (!seeded) {
      await git(["read-tree", "HEAD"], { cwd, env });
    }

    await git([...RAW_BYTES, "add", "--all"], { cwd, env });
    const edgeFiles = await existingFiles(cwd, input.edgePaths);

    if (edgeFiles.length > 0) {
      await git([...RAW_BYTES, "add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        cwd,
        env,
        input: `${edgeFiles.join("\0")}\0`,
      });
    }

    const tree = await gitText(["write-tree"], { cwd, env });
    // Keep the refreshed stat cache for next time. Concurrent snapshots each
    // rename a complete index into place, so the survivor is always valid.
    await rename(tempIndex, input.indexFile);

    return tree;
  } finally {
    await rm(tempIndex, { force: true });
  }
}

async function existingFiles(worktree: string, paths: ReadonlyArray<string>): Promise<string[]> {
  const found: string[] = [];

  for (const file of paths) {
    const stats = await lstat(path.join(worktree, file)).catch(() => null);

    if (stats && !stats.isDirectory()) {
      found.push(file);
    }
  }

  return found;
}

export interface HandoffTarget {
  readonly worktree: string;
  /** Where the throwaway index goes: never inside the worktree. */
  readonly scratchDir: string;
  readonly baseSha: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string | null }>;
}

/**
 * The tree a handoff_in would leave behind (base commit plus the edge's
 * files), built in a throwaway index without touching the worktree.
 */
export async function handoffTargetTree(target: HandoffTarget): Promise<string> {
  const cwd = target.worktree;
  const tempIndex = path.join(target.scratchDir, `target-${randomUUID()}.tmp`);
  const env = { GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: "1" };

  try {
    await git(["read-tree", target.baseSha], { cwd, env });
    const modes = await baseModes(cwd, target.baseSha, target.files.map((file) => file.path));
    const lines: string[] = [];

    for (const file of target.files) {
      if (file.content === null) {
        lines.push(`0 ${"0".repeat(40)}\t${file.path}`);
      } else {
        const sha = await gitText(["hash-object", "-w", "--no-filters", "--stdin"], { cwd, input: file.content });
        lines.push(`${modes.get(file.path) ?? "100644"} ${sha}\t${file.path}`);
      }
    }

    if (lines.length > 0) {
      await git(["update-index", "-z", "--index-info"], { cwd, env, input: `${lines.join("\0")}\0` });
    }

    return await gitText(["write-tree"], { cwd, env });
  } finally {
    await rm(tempIndex, { force: true });
  }
}

async function baseModes(worktree: string, sha: string, paths: ReadonlyArray<string>): Promise<Map<string, string>> {
  const modes = new Map<string, string>();

  if (paths.length === 0) {
    return modes;
  }

  const { stdout } = await git(["ls-tree", "-z", sha, "--", ...paths], { cwd: worktree, env: { GIT_LITERAL_PATHSPECS: "1" } });

  for (const record of stdout.toString("utf8").split("\0")) {
    const tab = record.indexOf("\t");

    if (tab !== -1) {
      modes.set(record.slice(tab + 1), record.slice(0, record.indexOf(" ")));
    }
  }

  return modes;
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
export async function captureChanges(snapshot: SnapshotInput, baselineTree: string): Promise<CapturedChanges> {
  const worktree = snapshot.worktree;
  const tree = await snapshotTree(snapshot);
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

  // The list is bounded by the protocol; a non-empty list is all the edge needs to stay needs_wake.
  return { files: result, skipped: skipped.slice(0, MAX_SKIPPED_REPORTED), totalBytes, tree };
}
