import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { createReviewCheckpointManager, readReviewRef } from "./review-checkpoints.js";

const execFileAsync = promisify(execFile);

test("a clean workspace reports no changes from the last-shown checkpoint", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_clean", root });
  const clean = await manager.reviewChanges({ workspaceId: "ws_clean", root });

  assert.equal(clean.summary.files, 0);
  assert.equal(clean.patch, "");
});

test("review trees match a fresh index even when a linked worktree has staged changes", async (t) => {
  const root = await committedRepository(t);
  await writeFile(join(root, ".gitignore"), "*.ignored\n");
  await writeFile(join(root, "tracked.ignored"), "tracked despite the ignore rule\n");
  await writeFile(join(root, "deleted.txt"), "tracked file to delete\n");
  await git(root, ["add", ".gitignore", "deleted.txt"]);
  await git(root, ["add", "-f", "tracked.ignored"]);
  await git(root, ["commit", "-m", "Add snapshot fixtures"]);

  const worktreeDir = await mkdtemp(join(tmpdir(), "devspace-review-linked-test-"));
  t.after(() => rm(worktreeDir, { recursive: true, force: true }));
  const worktree = join(worktreeDir, "checkout");
  await git(root, ["worktree", "add", "--detach", worktree]);
  await git(worktree, ["rm", "--cached", "tracked.ignored"]);
  await writeFile(join(worktree, "tracked.ignored"), "still present on disk\n");
  await writeFile(join(worktree, "staged.ignored"), "an ignored file staged by the user\n");
  await git(worktree, ["add", "-f", "staged.ignored"]);
  await writeFile(join(worktree, "README.md"), "staged content\n");
  await git(worktree, ["add", "README.md"]);
  await writeFile(join(worktree, "README.md"), "working tree content\n");
  await rm(join(worktree, "deleted.txt"));
  await writeFile(join(worktree, "untracked.txt"), "untracked content\n");
  const indexPath = await gitOutput(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const indexBefore = await readFile(indexPath);
  const workspaceId = "ws_linked";
  const manager = createReviewCheckpointManager();

  assert.deepEqual(await manager.initializeWorkspace({ workspaceId, root: worktree }), { available: true });
  const baseline = `refs/devspace/review/${workspaceId}/open`;
  assert.equal(await gitOutput(worktree, ["rev-parse", `${baseline}^{tree}`]), await freshSnapshotTree(t, worktree, "HEAD"));
  assert.equal(await gitOutput(worktree, ["show", `${baseline}:README.md`]), "working tree content");
  assert.equal(await gitOutput(worktree, ["show", `${baseline}:tracked.ignored`]), "still present on disk");
  await assert.rejects(() => git(worktree, ["cat-file", "-e", `${baseline}:staged.ignored`]));

  await writeFile(join(worktree, ".gitignore"), "*.ignored\nuntracked.txt\n");
  await writeFile(join(worktree, "untracked.txt"), "changed after workspace open\n");
  const review = await manager.reviewChanges({ workspaceId, root: worktree, markReviewed: false });
  assert.equal(
    await gitOutput(worktree, ["rev-parse", `${review.reviewRef}^{tree}`]),
    await freshSnapshotTree(t, worktree, baseline),
  );
  assert.deepEqual(await readFile(indexPath), indexBefore);
});

test("review snapshots capture files hidden from Git status by index flags", async (t) => {
  const root = await committedRepository(t);
  await git(root, ["update-index", "--assume-unchanged", "README.md"]);
  await writeFile(join(root, "README.md"), "changed despite assume-unchanged\n");
  const workspaceId = "ws_assumed";
  const manager = createReviewCheckpointManager();

  assert.deepEqual(await manager.initializeWorkspace({ workspaceId, root }), { available: true });
  const baseline = `refs/devspace/review/${workspaceId}/open`;
  assert.equal(await gitOutput(root, ["show", `${baseline}:README.md`]), "changed despite assume-unchanged");
  assert.match(await gitOutput(root, ["ls-files", "-v", "README.md"]), /^h /);
});

test("review snapshots apply changed clean filters to files with cached stat data", async (t) => {
  const root = await committedRepository(t);
  const dataPath = join(root, "data.txt");
  await writeFile(dataPath, "one\r\ntwo\r\n");
  await utimes(dataPath, 1, 1);
  await git(root, ["-c", "core.autocrlf=false", "add", "data.txt"]);
  await git(root, ["commit", "-m", "Track CRLF data"]);
  await git(root, ["config", "core.autocrlf", "false"]);
  await writeFile(join(root, ".gitattributes"), "data.txt text\n");
  const workspaceId = "ws_normalized";
  const manager = createReviewCheckpointManager();

  assert.deepEqual(await manager.initializeWorkspace({ workspaceId, root }), { available: true });
  const baseline = `refs/devspace/review/${workspaceId}/open`;
  assert.equal(await gitOutput(root, ["rev-parse", `${baseline}^{tree}`]), await freshSnapshotTree(t, root, "HEAD"));
  assert.equal(await gitOutput(root, ["show", `${baseline}:data.txt`]), "one\ntwo");

  await git(root, ["add", ".gitattributes"]);
  await git(root, ["add", "--renormalize", "data.txt"]);
  await git(root, ["commit", "-m", "Normalize CRLF data"]);
  await writeFile(join(root, ".gitattributes"), "# No conversion\n");

  const review = await manager.reviewChanges({ workspaceId, root, markReviewed: false });
  assert.equal(
    await gitOutput(root, ["rev-parse", `${review.reviewRef}^{tree}`]),
    await freshSnapshotTree(t, root, baseline),
  );
  assert.equal(await gitOutput(root, ["show", `${review.reviewRef}:data.txt`]), "one\r\ntwo");
});

test("initialization reports whether aggregate review is available", async (t) => {
  const gitRoot = await committedRepository(t);
  const plainRoot = await mkdtemp(join(tmpdir(), "devspace-review-plain-test-"));
  t.after(() => rm(plainRoot, { recursive: true, force: true }));
  const manager = createReviewCheckpointManager();

  assert.deepEqual(
    await manager.initializeWorkspace({ workspaceId: "ws_git", root: gitRoot }),
    { available: true },
  );

  const unavailable = await manager.initializeWorkspace({
    workspaceId: "ws_plain",
    root: plainRoot,
  });

  assert.equal(unavailable.available, false);

  if (!unavailable.available) assert.match(unavailable.reason, /git repository/i);
});

test("show_changes reports and advances the last-shown checkpoint", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_incremental", root });

  await writeFile(join(root, "README.md"), "hello\nworld\n");
  await writeFile(join(root, "new.txt"), "new\n");

  const unreviewed = await manager.reviewChanges({
    workspaceId: "ws_incremental",
    root,
    markReviewed: false,
  });

  assert.deepEqual(unreviewed.files.map((file) => file.path).sort(), ["README.md", "new.txt"]);
  assert.equal(unreviewed.summary.additions, 2);
  assert.match(unreviewed.patch, /world/);

  const markedReviewed = await manager.reviewChanges({
    workspaceId: "ws_incremental",
    root,
    markReviewed: true,
  });

  assert.equal(markedReviewed.summary.files, 2);
  assert.match(markedReviewed.reviewRef, /^[0-9a-f]{40,64}$/);

  const restored = await manager.reviewByRef({
    workspaceId: "ws_incremental",
    root,
    reviewRef: markedReviewed.reviewRef,
  });

  assert.deepEqual(restored.summary, markedReviewed.summary);
  assert.deepEqual(restored.files, markedReviewed.files);
  assert.equal(restored.patch, markedReviewed.patch);

  const afterReviewed = await manager.reviewChanges({ workspaceId: "ws_incremental", root });
  assert.equal(afterReviewed.summary.files, 0);
  assert.equal(afterReviewed.patch, "");
});

test("file types come from git status, not from line counts", async (t) => {
  const root = await committedRepository(t);
  const body = (name: string) => Array.from({ length: 10 }, (_, i) => `${name} line ${i}\n`).join("");
  await writeFile(join(root, "append.txt"), "one\ntwo\n");
  await writeFile(join(root, "truncate.txt"), "one\ntwo\nthree\n");
  await writeFile(join(root, "remove.txt"), "bye\n");
  await writeFile(join(root, "moved.txt"), body("moved"));
  await writeFile(join(root, "edited-move.txt"), body("edited"));
  await writeFile(join(root, "image.bin"), Buffer.from([0, 1, 2, 3]));
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "Fixtures"]);

  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_types", root });

  await writeFile(join(root, "append.txt"), "one\ntwo\nthree\n");
  await writeFile(join(root, "truncate.txt"), "one\n");
  await writeFile(join(root, "added.txt"), "fresh\n");
  await unlink(join(root, "remove.txt"));
  await rename(join(root, "moved.txt"), join(root, "renamed.txt"));
  await rename(join(root, "edited-move.txt"), join(root, "edited-renamed.txt"));
  await writeFile(join(root, "edited-renamed.txt"), `${body("edited")}extra\n`);
  await writeFile(join(root, "image.bin"), Buffer.from([0, 1, 2, 3, 4]));
  await writeFile(join(root, "added.bin"), Buffer.from([0, 255, 0, 255]));

  const review = await manager.reviewChanges({ workspaceId: "ws_types", root });
  const types = Object.fromEntries(review.files.map((file) => [file.path, file.type]));
  assert.deepEqual(types, {
    "added.bin": "new",
    "added.txt": "new",
    "append.txt": "change",
    "edited-renamed.txt": "rename-changed",
    "image.bin": "change",
    "remove.txt": "deleted",
    "renamed.txt": "rename-pure",
    "truncate.txt": "change",
  });
  const renamed = review.files.find((file) => file.path === "renamed.txt");
  assert.equal(renamed?.previousPath, "moved.txt");
});

test("historical review refs survive later reviews and manager restarts", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_history", root });

  await writeFile(join(root, "README.md"), "hello\nfirst\n");
  const first = await manager.reviewChanges({ workspaceId: "ws_history", root });

  await writeFile(join(root, "README.md"), "hello\nfirst\nsecond\n");
  const second = await manager.reviewChanges({ workspaceId: "ws_history", root });
  assert.notEqual(first.reviewRef, second.reviewRef);

  const restarted = createReviewCheckpointManager();

  const restoredFirst = await restarted.reviewByRef({
    workspaceId: "ws_history",
    root,
    reviewRef: first.reviewRef,
  });

  assert.deepEqual(restoredFirst.summary, first.summary);
  assert.equal(restoredFirst.patch, first.patch);
  assert.match(restoredFirst.patch, /\+first/);
  assert.doesNotMatch(restoredFirst.patch, /\+second/);
});

test("pinned checkpoints stay reviewable after the baseline history is rewritten", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_pinned", root });

  await writeFile(join(root, "README.md"), "hello\nfirst\n");
  const first = await manager.reviewChanges({ workspaceId: "ws_pinned", root });

  // Losing the baseline makes the next review restart from workspace open, so
  // the first checkpoint is no longer an ancestor of the baseline.
  await deleteReviewRef(root, "ws_pinned", "baseline");
  const restarted = createReviewCheckpointManager();
  await writeFile(join(root, "README.md"), "hello\nfirst\nsecond\n");
  await restarted.reviewChanges({ workspaceId: "ws_pinned", root });

  const restored = await restarted.reviewByRef({ workspaceId: "ws_pinned", root, reviewRef: first.reviewRef });
  assert.equal(restored.patch, first.patch);
  assert.equal((await readReviewRef(root, first.reviewRef)).patch, first.patch);
});

test("review refs are scoped to the workspace review history", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_scoped", root });

  const head = await gitOutput(root, ["rev-parse", "HEAD"]);
  await assert.rejects(
    () => manager.reviewByRef({ workspaceId: "ws_scoped", root, reviewRef: head }),
    /Unknown review reference/,
  );
  await assert.rejects(
    () => readReviewRef(root, head),
    /Unknown DevSpace review reference/,
  );
});

test("review checkpoints survive a manager restart", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_restart", root });

  await writeFile(join(root, "README.md"), "hello\nworld\n");
  await manager.reviewChanges({ workspaceId: "ws_restart", root, markReviewed: true });

  const restartedManager = createReviewCheckpointManager();
  await restartedManager.initializeWorkspace({ workspaceId: "ws_restart", root });
  await writeFile(join(root, "later.txt"), "after restart\n");

  const afterRestart = await restartedManager.reviewChanges({
    workspaceId: "ws_restart",
    root,
    markReviewed: false,
  });

  assert.deepEqual(afterRestart.files.map((file) => file.path), ["later.txt"]);
  assert.match(afterRestart.patch, /after restart/);
  assert.doesNotMatch(afterRestart.patch, /world/);
});

test("concurrent initialization produces one usable checkpoint state", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  const [, concurrentReview] = await Promise.all([
    manager.initializeWorkspace({ workspaceId: "ws_concurrent", root }),
    manager.reviewChanges({ workspaceId: "ws_concurrent", root, markReviewed: false }),
  ]);

  assert.equal(concurrentReview.summary.files, 0);

  await writeFile(join(root, "later.txt"), "visible after initialization\n");

  const afterInitialization = await manager.reviewChanges({
    workspaceId: "ws_concurrent",
    root,
    markReviewed: false,
  });

  assert.deepEqual(afterInitialization.files.map((file) => file.path), ["later.txt"]);
});

test("a missing last-shown checkpoint falls back after restart and can be re-established", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_missing_baseline", root });

  await writeFile(join(root, "README.md"), "hello\nchanged\n");
  await deleteReviewRef(root, "ws_missing_baseline", "baseline");

  const restartedManager = createReviewCheckpointManager();
  await restartedManager.initializeWorkspace({ workspaceId: "ws_missing_baseline", root });

  const fallback = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: false,
  });

  assert.equal(fallback.summary.files, 1);
  assert.match(fallback.patch, /changed/);

  const reestablished = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: true,
  });

  assert.equal(reestablished.summary.files, 1);

  const afterReestablished = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: false,
  });

  assert.equal(afterReestablished.summary.files, 0);
});

test("a checkpoint workspace rejects a different root without changing its state", async (t) => {
  const root = await committedRepository(t);
  const otherRoot = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_root_mismatch", root });

  await assert.rejects(
    () => manager.reviewChanges({
      workspaceId: "ws_root_mismatch",
      root: otherRoot,
      markReviewed: false,
    }),
    /workspace root mismatch/,
  );

  await writeFile(join(root, "only-first-root.txt"), "first root\n");

  const review = await manager.reviewChanges({
    workspaceId: "ws_root_mismatch",
    root,
    markReviewed: false,
  });

  assert.deepEqual(review.files.map((file) => file.path), ["only-first-root.txt"]);
});

test("a concurrent review rejects a different root after initialization", async (t) => {
  const root = await committedRepository(t);
  const otherRoot = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  const [initialization, review] = await Promise.allSettled([
    manager.initializeWorkspace({ workspaceId: "ws_concurrent_root_mismatch", root }),
    manager.reviewChanges({
      workspaceId: "ws_concurrent_root_mismatch",
      root: otherRoot,
      markReviewed: false,
    }),
  ]);

  assert.equal(initialization.status, "fulfilled");
  assert.equal(review.status, "rejected");

  if (review.status === "rejected") {
    assert.match(String(review.reason), /workspace root mismatch/);
  }
});

test("an unborn repository is reviewable without creating a HEAD commit", async (t) => {
  const root = await unbornRepository(t);
  await writeFile(join(root, "existing.txt"), "present at open\n");
  const manager = createReviewCheckpointManager();

  const availability = await manager.initializeWorkspace({ workspaceId: "ws_unborn", root });
  assert.deepEqual(availability, { available: true });
  await assert.rejects(() => git(root, ["rev-parse", "--verify", "HEAD^{commit}"]));

  await writeFile(join(root, "created-after-open.txt"), "new file\n");

  const review = await manager.reviewChanges({
    workspaceId: "ws_unborn",
    root,
    markReviewed: false,
  });

  assert.deepEqual(review.files.map((file) => file.path), ["created-after-open.txt"]);
  assert.equal(review.files[0]?.type, "new");
  assert.match(review.patch, /new file/);
});

test("a broken HEAD is not treated as an unborn repository", async (t) => {
  const root = await committedRepository(t);
  const head = await gitOutput(root, ["rev-parse", "HEAD"]);
  await rm(join(root, ".git", "objects", head.slice(0, 2), head.slice(2)));
  const manager = createReviewCheckpointManager();

  const availability = await manager.initializeWorkspace({ workspaceId: "ws_broken_head", root });

  assert.equal(availability.available, false);
});

test("an unborn review baseline survives the first user commit", async (t) => {
  const root = await unbornRepository(t);
  await writeFile(join(root, "existing.txt"), "present at open\n");
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_first_commit", root });
  await writeFile(join(root, "before-first-commit.txt"), "reviewed before commit\n");
  await manager.reviewChanges({ workspaceId: "ws_first_commit", root });

  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-m", "Initial commit"]);
  await writeFile(join(root, "after-first-commit.txt"), "created after commit\n");

  const review = await manager.reviewChanges({
    workspaceId: "ws_first_commit",
    root,
    markReviewed: false,
  });

  assert.deepEqual(review.files.map((file) => file.path), ["after-first-commit.txt"]);
  assert.match(review.patch, /created after commit/);
  assert.doesNotMatch(review.patch, /reviewed before commit/);
});

async function committedRepository(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-review-checkpoints-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "devspace@example.com"]);
  await git(root, ["config", "user.name", "DevSpace Test"]);
  await writeFile(join(root, "README.md"), "hello\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "Initial commit"]);

  return root;
}

async function unbornRepository(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-review-unborn-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "devspace@example.com"]);
  await git(root, ["config", "user.name", "DevSpace Test"]);

  return root;
}

async function freshSnapshotTree(t: TestContext, cwd: string, parent: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "devspace-review-reference-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  await execFileAsync("git", ["read-tree", parent], { cwd, env });
  await execFileAsync("git", ["add", "-A", "--", "."], { cwd, env });

  return (await execFileAsync("git", ["write-tree"], { cwd, env })).stdout.trim();
}

async function deleteReviewRef(
  root: string,
  workspaceId: string,
  checkpoint: "open" | "baseline",
): Promise<void> {
  await git(root, ["update-ref", "-d", `refs/devspace/review/${workspaceId}/${checkpoint}`]);
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}
