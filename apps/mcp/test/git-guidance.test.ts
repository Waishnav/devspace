import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

const ORG = "org_git";
const WORKSPACE = "ws_git_guidance";
const BASE_SHA = "1111111111111111111111111111111111111111";

function stub() {
  return env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, WORKSPACE));
}

async function bash(command: string) {
  const result = await stub().execBash({ organizationId: ORG, command });

  if (!result.ok) {
    throw new Error(`execBash failed: ${result.error}`);
  }

  return result;
}

describe("unsupported git forms", () => {
  it("fail with one line naming the working alternative, while supported forms still reach git", async () => {
    const hydrated = await stub().hydrateFromSnapshot({
      operationId: "op_git",
      workspaceId: WORKSPACE,
      organizationId: ORG,
      userId: "user_test",
      repo: "wyomlabs/devspace",
      baseRef: "main",
      baseSha: BASE_SHA,
      skippedFilesCount: 0,
      files: [{ path: "src/a.ts", content: "export const a = 1;\n" }],
    });

    expect(hydrated.ok).toBe(true);

    const refused: ReadonlyArray<readonly [string, string]> = [
      ["git show main:src/a.ts", "read tool"],
      ["git show HEAD:src/a.ts", "contents/src/a.ts?ref=HEAD"],
      ["git diff main..HEAD", "compare/main...HEAD"],
      ["git diff origin/main...feature --stat", "compare/origin/main...feature"],
      ["git log -p", "-p is not available"],
      ["git log --oneline -- src/a.ts", "commits?path="],
      ["git log src/a.ts", "commits?path=src/a.ts"],
      ["git --no-pager log --stat", "--stat is not available"],
      ["git grep foo", "rg"],
      ["git rebase main", "rebase is not available"],
      ["git worktree add ../x", "open_workspace"],
      ["git cherry-pick abc123", "edit tool"],
      ["git merge-base HEAD main", BASE_SHA],
      ["git blame src/a.ts", "commits?path="],
    ];

    for (const [command, alternative] of refused) {
      const result = await bash(command);

      expect({ command, exitCode: result.exitCode, stdout: result.stdout }).toEqual({ command, exitCode: 1, stdout: "" });
      expect(result.stderr, command).toContain(alternative);
      expect(result.stderr.trim().split("\n"), command).toHaveLength(1);
    }

    // Supported forms are not intercepted: they reach the workspace git, whose own
    // output never carries the guidance wording.
    for (const command of ["git status --short", "git log -n 1 --oneline", "git diff --stat", "git show"]) {
      const result = await bash(command);

      expect(result.stderr, command).not.toMatch(/is not available|is not supported|supports only/);
    }
  });
});
