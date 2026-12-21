import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  applyEdits,
  MAX_GREP_MATCHES,
  MAX_LIST_ENTRIES,
  MAX_WORKSPACE_FILE_BYTES,
  utf8ByteLength,
  type FileOperation,
  type RunnerResultBody,
} from "@devspace/core";
import { Effect } from "effect";
import { RunnerError } from "./errors.ts";
import { git } from "./git.ts";
import { resolveContained, resolveContainedOrRoot } from "./paths.ts";

type ListEntry = { path: string; type: "file" | "dir" | "symlink"; size: number };

type GrepMatch = { path: string; line: number; text: string };

const MAX_GREP_LINE_CHARS = 500;

/** Whether an operation can change the worktree's files. */
export function isMutation(operation: FileOperation): boolean {
  return operation.op === "write" || operation.op === "edit";
}

/** Runs one file operation inside `worktree`. Every path goes through containment first. */
export async function runFileOperation(worktree: string, operation: FileOperation): Promise<RunnerResultBody> {
  switch (operation.op) {
    case "read": {
      const target = await resolveContained(worktree, operation.path);
      const content = await readText(target.absolute, target.relative);

      return { kind: "read", path: target.relative, content, bytes: utf8ByteLength(content) };
    }

    case "write": {
      const target = await resolveContained(worktree, operation.path);
      await mkdir(path.dirname(target.absolute), { recursive: true });
      await writeFile(target.absolute, operation.content, "utf8");

      return { kind: "write", path: target.relative, bytes: utf8ByteLength(operation.content) };
    }

    case "edit": {
      const target = await resolveContained(worktree, operation.path);
      const original = await readText(target.absolute, target.relative);

      // Same function as the edge, so an edit means the same thing wherever the workspace lives.
      const edited = Effect.runSync(
        Effect.match(applyEdits(target.relative, original, operation.edits), {
          onFailure: (error) => ({ ok: false as const, message: error.message }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      );

      if (!edited.ok) {
        throw new RunnerError("edit_conflict", edited.message);
      }

      if (utf8ByteLength(edited.value) > MAX_WORKSPACE_FILE_BYTES) {
        throw new RunnerError("too_large", `Edited "${target.relative}" would exceed ${MAX_WORKSPACE_FILE_BYTES} bytes.`);
      }

      await writeFile(target.absolute, edited.value, "utf8");

      return { kind: "edit", path: target.relative, appliedCount: operation.edits.length };
    }

    case "list":
      return listEntries(worktree, operation.path, operation.recursive ?? false);

    case "grep":
      return grep(worktree, operation);
  }
}

async function readText(absolute: string, relative: string): Promise<string> {
  const stats = await lstat(absolute).catch(() => null);

  if (!stats) {
    throw new RunnerError("not_found", `File not found in worktree: "${relative}"`);
  }

  if (stats.isDirectory()) {
    throw new RunnerError("not_found", `"${relative}" is a directory, not a file.`);
  }

  if (stats.size > MAX_WORKSPACE_FILE_BYTES) {
    throw new RunnerError("too_large", `"${relative}" is ${stats.size} bytes; the limit is ${MAX_WORKSPACE_FILE_BYTES}.`);
  }

  return readFile(absolute, "utf8");
}

function entryType(stats: { isDirectory(): boolean; isSymbolicLink(): boolean }): ListEntry["type"] {
  return stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "dir" : "file";
}

async function listEntries(worktree: string, requested: string | undefined, recursive: boolean): Promise<RunnerResultBody> {
  const target = await resolveContainedOrRoot(worktree, requested);
  const stats = await lstat(target.absolute).catch(() => null);

  if (!stats) {
    throw new RunnerError("not_found", `Path not found in worktree: "${requested ?? "."}"`);
  }

  if (!stats.isDirectory()) {
    return { kind: "list", entries: [{ path: target.relative, type: entryType(stats), size: stats.size }], truncated: false };
  }

  const entries: ListEntry[] = [];
  let truncated = false;

  if (recursive) {
    // Recursive listings follow Git's view (tracked + untracked, minus
    // ignored) so node_modules and build output do not flood the result.
    const { stdout } = await git(
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", target.relative === "" ? "." : target.relative],
      { cwd: worktree },
    );

    const paths = [...new Set(stdout.toString("utf8").split("\0").filter((entry) => entry.length > 0))].sort();

    for (const relative of paths) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        break;
      }

      const entryStats = await lstat(path.join(worktree, relative)).catch(() => null);

      // `ls-files --cached` still lists tracked files deleted from disk.
      if (entryStats) {
        entries.push({ path: relative, type: entryType(entryStats), size: entryStats.size });
      }
    }
  } else {
    const dirents = (await readdir(target.absolute, { withFileTypes: true })).sort((left, right) =>
      left.name < right.name ? -1 : 1,
    );

    for (const dirent of dirents) {
      if (dirent.name === ".git") {
        continue;
      }

      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        break;
      }

      const relative = target.relative === "" ? dirent.name : `${target.relative}/${dirent.name}`;
      const entryStats = await lstat(path.join(target.absolute, dirent.name));
      entries.push({ path: relative, type: entryType(entryStats), size: entryStats.isDirectory() ? 0 : entryStats.size });
    }
  }

  return { kind: "list", entries, truncated };
}

// `git grep --untracked` gives ripgrep-like semantics (respects ignores,
// includes new files) without depending on `rg` being installed.
async function grep(worktree: string, operation: Extract<FileOperation, { op: "grep" }>): Promise<RunnerResultBody> {
  const target = await resolveContainedOrRoot(worktree, operation.path);
  const limit = Math.min(operation.maxMatches ?? MAX_GREP_MATCHES, MAX_GREP_MATCHES);

  const args = [
    "grep",
    "--untracked",
    "-I",
    "-n",
    "-z",
    "--no-color",
    operation.fixedStrings ? "-F" : "-E",
    ...(operation.ignoreCase ? ["-i"] : []),
    "-e",
    operation.pattern,
    "--",
    target.relative === "" ? "." : target.relative,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
    const matches: GrepMatch[] = [];
    let pending = "";
    let stderr = "";
    let truncated = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      let newline = pending.indexOf("\n");

      while (newline !== -1 && !truncated) {
        const record = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const [file = "", line = "0", ...rest] = record.split("\0");
        const text = rest.join("\0");

        if (matches.length >= limit) {
          truncated = true;
          child.kill("SIGTERM");
          break;
        }

        matches.push({ path: file, line: Number(line), text: text.slice(0, MAX_GREP_LINE_CHARS) });
        newline = pending.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      // Exit 1 means "no matches"; a kill after truncation is expected.
      if (code === 0 || code === 1 || truncated) {
        resolve({ kind: "grep", matches, truncated });
      } else {
        reject(new RunnerError("invalid_frame", `grep failed: ${stderr.trim() || `exit ${code}`}`));
      }
    });
  });
}
