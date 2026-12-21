import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HandoffFile, SkippedFile, HandoffOutFile, WorktreeSummary } from "@devspace/core";
import { z } from "zod";
import { captureChanges, handoffTargetTree, snapshotTree, type SnapshotInput } from "./changes.ts";
import { git, gitText } from "./git.ts";
import { KeyedMutex } from "./mutex.ts";
import { normalizeContainedPath, resolveContained } from "./paths.ts";
import { RunnerError } from "./errors.ts";

export const MAX_WORKTREES = 10;
const POOL_LOCK = "\0pool";

const WorktreeState = z.object({
  baseSha: z.string(),
  /** Tree hash of the worktree right after `handoff_in`: what `handoff_out` diffs against. */
  baselineTree: z.string(),
  /** Tree hash the edge is known to hold: the baseline, or the last `handoff_out` the edge acknowledged. */
  syncedTree: z.string(),
  /**
   * True only after the edge acknowledged taking everything back (`handoff_ack`): the
   * Codespace no longer owns the workspace. Only then may the pool remove the worktree.
   */
  released: z.boolean().default(false),
  /** Tree of the last complete `handoff_out`, waiting for the edge's acknowledgement. */
  reportedTree: z.string().nullable().default(null),
  /** Paths the edge sent at the last handoff_in; tracked whatever .gitignore says. */
  edgePaths: z.array(z.string()),
  lastUsedAt: z.number(),
});

type WorktreeState = z.infer<typeof WorktreeState>;

const PoolStateFile = z.object({
  version: z.literal(1),
  worktrees: z.record(z.string(), WorktreeState),
});

type PoolStateFile = z.infer<typeof PoolStateFile>;

export interface HandoffOutResult {
  readonly baseSha: string;
  readonly tree: string;
  readonly files: HandoffOutFile[];
  readonly skipped: SkippedFile[];
  readonly totalBytes: number;
}

export interface WorktreePoolOptions {
  readonly maxWorktrees?: number;
  readonly now?: () => number;
  /** True while a command is running in the workspace; busy worktrees are never pruned. */
  readonly isBusy?: (workspaceId: string) => boolean;
}

/**
 * Per-workspace Git worktrees under `<repo>/.devspace/worktrees/<id>`.
 *
 * State survives runner restarts in `.devspace/state.json`. Pruning is
 * exact rather than flag-based: a worktree may go only when its current
 * non-ignored content hashes to the tree the edge already holds, so changes
 * made by any means (file ops, commands, a restart in between) are never lost.
 */
export class WorktreePool {
  readonly repoRoot: string;
  private readonly stateDir: string;
  private readonly maxWorktrees: number;
  private readonly now: () => number;
  private readonly isBusy: (workspaceId: string) => boolean;
  private readonly locks = new KeyedMutex();
  private state: Record<string, WorktreeState>;
  private saving: Promise<void> = Promise.resolve();

  private constructor(repoRoot: string, state: Record<string, WorktreeState>, options: WorktreePoolOptions) {
    this.repoRoot = repoRoot;
    this.stateDir = path.join(repoRoot, ".devspace");
    this.state = state;
    this.maxWorktrees = options.maxWorktrees ?? MAX_WORKTREES;
    this.now = options.now ?? Date.now;
    this.isBusy = options.isBusy ?? (() => false);
  }

  static async open(repoDir: string, options: WorktreePoolOptions = {}): Promise<WorktreePool> {
    const repoRoot = await gitText(["rev-parse", "--show-toplevel"], { cwd: repoDir });
    const stateDir = path.join(repoRoot, ".devspace");
    await mkdir(path.join(stateDir, "worktrees"), { recursive: true });
    await excludeStateDir(repoRoot);

    const worktrees = await readState(path.join(stateDir, "state.json"));
    const pool = new WorktreePool(repoRoot, worktrees, options);

    for (const id of Object.keys(worktrees)) {
      if (!(await isDirectory(pool.worktreePath(id)))) {
        delete pool.state[id];
      }
    }

    await pool.save();

    return pool;
  }

  worktreePath(workspaceId: string): string {
    return path.join(this.stateDir, "worktrees", workspaceId);
  }

  private indexPath(workspaceId: string): string {
    return path.join(this.stateDir, "index", workspaceId);
  }

  private snapshotInput(workspaceId: string, edgePaths: ReadonlyArray<string>): SnapshotInput {
    return { worktree: this.worktreePath(workspaceId), indexFile: this.indexPath(workspaceId), edgePaths };
  }

  has(workspaceId: string): boolean {
    return workspaceId in this.state;
  }

  /** The worktree directory for a workspace that has had a `handoff_in`. */
  require(workspaceId: string): string {
    if (!this.has(workspaceId)) {
      throw new RunnerError("unknown_workspace", `No worktree for workspace "${workspaceId}"; send handoff_in first.`);
    }

    return this.worktreePath(workspaceId);
  }

  touch(workspaceId: string): void {
    const entry = this.state[workspaceId];

    if (entry) {
      this.state[workspaceId] = { ...entry, lastUsedAt: this.now() };
    }
  }

  /** Serializes mutations of one workspace (handoffs, writes, edits). */
  withWorkspace<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
    return this.locks.run(workspaceId, task);
  }

  async summaries(): Promise<WorktreeSummary[]> {
    const summaries: WorktreeSummary[] = [];

    for (const [workspaceId, entry] of Object.entries(this.state)) {
      summaries.push({
        workspaceId,
        baseSha: entry.baseSha,
        handedOut: await this.withWorkspace(workspaceId, () => this.isSynced(workspaceId)).catch(() => false),
        lastUsedAt: entry.lastUsedAt,
      });
    }

    return summaries;
  }

  async handoffIn(input: {
    readonly workspaceId: string;
    readonly baseSha: string;
    readonly branch?: string;
    readonly files: ReadonlyArray<HandoffFile>;
  }): Promise<{ created: boolean; applied: number }> {
    return this.withWorkspace(input.workspaceId, async () => {
      const worktree = this.worktreePath(input.workspaceId);
      const entry = this.state[input.workspaceId];
      const exists = entry !== undefined && (await isDirectory(worktree));
      // Every path's spelling is validated before anything on disk changes;
      // symlinks are checked against the reset worktree just before writing.
      const files = input.files.map((file) => ({ relative: normalizeContainedPath(file.path), content: file.content }));
      const edgePaths = [...new Set(files.map((file) => file.relative))].sort();

      await this.ensureCommit(input.baseSha);

      if (exists) {
        // The worktree is the only copy of work no complete handoff_out has
        // carried, so it is never overwritten: the caller keeps using it, or
        // runs handoff_out first. Content that already equals what this
        // handoff would produce is not at risk.
        const current = await snapshotTree(this.snapshotInput(input.workspaceId, entry.edgePaths));

        if (current !== entry.syncedTree) {
          const target = await handoffTargetTree({
            worktree,
            scratchDir: path.dirname(this.indexPath(input.workspaceId)),
            baseSha: input.baseSha,
            files: files.map((file) => ({ path: file.relative, content: file.content })),
          });

          if (current !== target) {
            throw new RunnerError(
              "unsynced_changes",
              `Workspace "${input.workspaceId}" holds changes that have not been handed out; run handoff_out or keep using the worktree.`,
            );
          }
        }

        // Ignored files (node_modules, build caches) are kept: they are what
        // makes a warm worktree warm.
        await git(["checkout", "--detach", "--force", input.baseSha], { cwd: worktree });
        await git(["clean", "-fdq"], { cwd: worktree });
      } else {
        // Creation is serialized across workspaces so two new workspaces
        // cannot both claim the last free slot.
        await this.locks.run(POOL_LOCK, async () => {
          await this.makeRoom(input.workspaceId);
          await git(["worktree", "prune"], { cwd: this.repoRoot });
          await rm(worktree, { recursive: true, force: true });
          await git(["worktree", "add", "--detach", "--force", worktree, input.baseSha], { cwd: this.repoRoot });
        });
      }

      for (const file of files) {
        const target = await resolveContained(worktree, file.relative);

        if (file.content === null) {
          await rm(target.absolute, { force: true, recursive: false });
        } else {
          await mkdir(path.dirname(target.absolute), { recursive: true });
          await writeFile(target.absolute, file.content, "utf8");
        }
      }

      if (input.branch !== undefined) {
        await this.checkoutWorkingBranch(worktree, input.branch);
      }

      // A fresh private index: the baseline is this wake's content, nothing older.
      await rm(this.indexPath(input.workspaceId), { force: true });
      const baselineTree = await snapshotTree(this.snapshotInput(input.workspaceId, edgePaths));
      this.state[input.workspaceId] = {
        baseSha: input.baseSha,
        baselineTree,
        syncedTree: baselineTree,
        // The Codespace owns the workspace from here until the edge acknowledges a sync-back.
        released: false,
        reportedTree: null,
        edgePaths,
        lastUsedAt: this.now(),
      };
      await this.save();

      return { created: !exists, applied: input.files.length };
    });
  }

  async handoffOut(workspaceId: string): Promise<HandoffOutResult> {
    return this.withWorkspace(workspaceId, async () => {
      const worktree = this.require(workspaceId);
      const entry = this.state[workspaceId];

      if (!entry) {
        throw new RunnerError("unknown_workspace", `No worktree for workspace "${workspaceId}".`);
      }

      const captured = await captureChanges({ ...this.snapshotInput(workspaceId, entry.edgePaths), worktree }, entry.baselineTree);

      // Reporting moves nothing: "synced" is what the edge confirms with handoff_ack,
      // for exactly this tree. A partial report can never be acknowledged.
      this.state[workspaceId] = {
        ...entry,
        lastUsedAt: this.now(),
        reportedTree: captured.skipped.length === 0 ? captured.tree : null,
      };
      await this.save();

      return {
        baseSha: entry.baseSha,
        tree: captured.tree,
        files: captured.files,
        skipped: captured.skipped,
        totalBytes: captured.totalBytes,
      };
    });
  }

  /**
   * The edge confirms it now holds everything the report for `tree` carried. Only the
   * last complete report can be acknowledged; content changed since stays unsynced,
   * because `isSynced` compares the worktree as it is now with `tree`.
   */
  async acknowledge(workspaceId: string, tree: string): Promise<boolean> {
    return this.withWorkspace(workspaceId, async () => {
      const entry = this.state[workspaceId];

      if (!entry || entry.reportedTree === null || entry.reportedTree !== tree) {
        return false;
      }

      this.state[workspaceId] = { ...entry, syncedTree: tree, released: true, reportedTree: null };
      await this.save();

      return true;
    });
  }

  /** The workspace was deleted: its worktree goes, synced or not. Commands must be stopped first. */
  async discard(workspaceId: string): Promise<boolean> {
    return this.withWorkspace(workspaceId, async () => {
      if (!this.state[workspaceId]) {
        return false;
      }

      await this.remove(workspaceId);

      return true;
    });
  }

  /** True when the worktree holds nothing the edge does not already have. */
  async isSynced(workspaceId: string): Promise<boolean> {
    const entry = this.state[workspaceId];

    if (!entry) {
      return false;
    }

    return (await snapshotTree(this.snapshotInput(workspaceId, entry.edgePaths))) === entry.syncedTree;
  }

  private async makeRoom(incoming: string): Promise<void> {
    const ids = Object.keys(this.state).filter((id) => id !== incoming);

    if (ids.length < this.maxWorktrees) {
      return;
    }

    const byAge = ids.sort((left, right) => (this.state[left]?.lastUsedAt ?? 0) - (this.state[right]?.lastUsedAt ?? 0));
    let excess = ids.length - this.maxWorktrees + 1;

    for (const id of byAge) {
      if (excess === 0) {
        return;
      }

      if (this.isBusy(id) || this.locks.isLocked(id)) {
        continue;
      }

      // Checked and removed under the victim's own lock, so no handoff or
      // write can slip in between "synced" and "gone".
      const removed = await this.withWorkspace(id, async () => {
        // Only a worktree the edge took back, unchanged since, may go.
        if (this.isBusy(id) || this.state[id]?.released !== true || !(await this.isSynced(id).catch(() => false))) {
          return false;
        }

        await this.remove(id);

        return true;
      });

      if (removed) {
        excess -= 1;
      }
    }

    if (excess > 0) {
      throw new RunnerError(
        "pool_full",
        `All ${this.maxWorktrees} worktrees hold changes that have not been handed out; run handoff_out first.`,
      );
    }
  }

  private async remove(workspaceId: string): Promise<void> {
    const worktree = this.worktreePath(workspaceId);
    await git(["worktree", "remove", "--force", worktree], { cwd: this.repoRoot, okCodes: [0, 128] });
    await rm(worktree, { recursive: true, force: true });
    await rm(this.indexPath(workspaceId), { force: true });
    delete this.state[workspaceId];
    await this.save();
  }

  /**
   * Puts the worktree on the workspace's working branch at the commit it already has, keeping
   * its files, and makes the branch track `origin/<branch>` so a plain `git push` lands there.
   * Content snapshots ignore HEAD, so this never changes what a handoff reports.
   */
  private async checkoutWorkingBranch(worktree: string, branch: string): Promise<void> {
    await git(["check-ref-format", "--branch", branch], { cwd: worktree });
    await git(["checkout", "--quiet", "--ignore-other-worktrees", "-B", branch], { cwd: worktree });
    await git(["config", `branch.${branch}.remote`, "origin"], { cwd: worktree });
    await git(["config", `branch.${branch}.merge`, `refs/heads/${branch}`], { cwd: worktree });
  }

  private async ensureCommit(sha: string): Promise<void> {
    const probe = () => git(["cat-file", "-e", `${sha}^{commit}`], { cwd: this.repoRoot, okCodes: [0, 1, 128] });

    if ((await probe()).code === 0) {
      return;
    }

    await git(["fetch", "--no-tags", "--quiet", "origin", sha], { cwd: this.repoRoot, okCodes: [0, 1, 128] });

    if ((await probe()).code !== 0) {
      throw new RunnerError("git_failed", `Commit ${sha} is not available in the Codespace and could not be fetched.`);
    }
  }

  /**
   * Writes are queued so they land in order, each through its own temp file
   * and an atomic rename: a reader sees the old state or the new one, never
   * a torn file. Each write takes the state as it is when its turn comes.
   */
  private save(): Promise<void> {
    const write = async () => {
      const file = path.join(this.stateDir, "state.json");
      const temp = `${file}.${randomUUID()}.tmp`;
      const body: PoolStateFile = { version: 1, worktrees: this.state };

      try {
        await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    };

    this.saving = this.saving.then(write, write);

    return this.saving;
  }
}

/**
 * Missing state means a fresh runner. Anything else that does not parse is
 * an error: treating it as "no worktrees" would forget unsynced work.
 */
async function readState(file: string): Promise<Record<string, WorktreeState>> {
  let raw: string;

  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    // SAFETY: readFile rejects with a Node ErrnoException.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }

    throw error;
  }

  let json: unknown;

  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }

  const parsed = PoolStateFile.safeParse(json);

  if (!parsed.success) {
    throw new Error(`Runner state at ${file} is unreadable; refusing to start so unsynced worktrees are not forgotten. Move it aside to start fresh.`);
  }

  return parsed.data.worktrees;
}

async function isDirectory(target: string): Promise<boolean> {
  return stat(target).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
}

// `.devspace/` lives inside the user's checkout; keep it out of their status
// without editing a tracked `.gitignore`.
async function excludeStateDir(repoRoot: string): Promise<void> {
  const excludeFile = path.resolve(repoRoot, await gitText(["rev-parse", "--git-path", "info/exclude"], { cwd: repoRoot }));
  const current = await readFile(excludeFile, "utf8").catch(() => "");

  if (current.split("\n").some((line) => line.trim() === "/.devspace/")) {
    return;
  }

  await mkdir(path.dirname(excludeFile), { recursive: true });
  await appendFile(excludeFile, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}/.devspace/\n`, "utf8");
}
