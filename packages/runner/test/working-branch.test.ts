import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorktreePool } from "../src/worktrees.ts";
import { makeRepo, tempDir } from "./helpers.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "DevSpace Test",
  GIT_AUTHOR_EMAIL: "test@devspace.invalid",
  GIT_COMMITTER_NAME: "DevSpace Test",
  GIT_COMMITTER_EMAIL: "test@devspace.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

describe("working branch", () => {
  it("a plain `git push` from a handed-in worktree lands on the workspace's working branch, and the report is unchanged", async () => {
    const repo = makeRepo({ "file.txt": "base\n" });
    const remote = tempDir("remote");
    run(remote, "init", "-q", "--bare");
    run(repo.dir, "remote", "add", "origin", remote);
    run(repo.dir, "push", "-q", "origin", "main");

    const pool = await WorktreePool.open(repo.dir);
    const branch = "devspace/ws_branch";
    await pool.handoffIn({ workspaceId: "ws_branch", baseSha: repo.sha, branch, files: [{ path: "edge.txt", content: "from the edge\n" }] });
    const worktree = pool.require("ws_branch");

    expect(run(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);

    writeFileSync(path.join(worktree, "file.txt"), "changed in the codespace\n");
    run(worktree, "add", "-A");
    run(worktree, "commit", "-q", "-m", "work");
    run(worktree, "push", "-q");

    expect(run(remote, "rev-parse", `refs/heads/${branch}`)).toBe(run(worktree, "rev-parse", "HEAD"));

    // Content is what a handoff reports; the commit did not hide the edit from the edge.
    const out = await pool.handoffOut("ws_branch");
    expect(out.files.map((file) => [file.path, file.content])).toEqual([["file.txt", "changed in the codespace\n"]]);
    repo.cleanup();
  });
});
