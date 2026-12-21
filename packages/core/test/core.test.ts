import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  applyEdits,
  computeDirtyWorkspaceDiff,
  computeWorkspaceDiff,
  detectRepoSetupState,
  distillCiLog,
  formatHeavyBinaryRedirect,
  formatReadOutput,
  normalizeWorkspacePath,
  parseRepoFullName,
} from "../src/index.ts";

describe("@devspace/core", () => {
  it("applies multiple non-overlapping edits cleanly", () => {
    const source = "const a = 1;\nconst b = 2;\nconst c = 3;\n";

    const result = Effect.runSync(
      applyEdits("src/math.ts", source, [
        { oldText: "const a = 1;", newText: "const a = 10;" },
        { oldText: "const c = 3;", newText: "const c = 30;" },
      ]),
    );

    expect(result).toBe("const a = 10;\nconst b = 2;\nconst c = 30;\n");
  });

  it("rejects ambiguous or overlapping edits", () => {
    const duplicateExit = Effect.runSyncExit(
      applyEdits("src/dup.ts", "foo\nfoo\n", [{ oldText: "foo", newText: "bar" }]),
    );

    expect(duplicateExit._tag).toBe("Failure");

    const overlapExit = Effect.runSyncExit(
      applyEdits("src/over.ts", "abcdef", [
        { oldText: "abcd", newText: "1" },
        { oldText: "cdef", newText: "2" },
      ]),
    );

    expect(overlapExit._tag).toBe("Failure");
  });

  it("blocks path traversal", () => {
    const exit = Effect.runSyncExit(normalizeWorkspacePath("../../etc/passwd"));
    expect(exit._tag).toBe("Failure");

    const clean = Effect.runSync(normalizeWorkspacePath("/src/index.ts"));
    expect(clean).toBe("src/index.ts");
  });

  it("computes unified diffs across added, modified, and deleted files", () => {
    const baseFiles = new Map<string, string>([
      ["README.md", "# DevSpace\n"],
      ["old.txt", "remove me\n"],
    ]);

    const currentFiles = new Map<string, string>([
      ["README.md", "# DevSpace v2\n"],
      ["new.ts", "export const ok = true;\n"],
    ]);

    const diff = computeWorkspaceDiff({
      workspaceId: "ws_test",
      repo: "wyomlabs/devspace",
      baseRef: "main",
      baseSha: "abc1234",
      baseFiles,
      currentFiles,
    });

    expect(diff.files.length).toBe(3);
    expect(diff.totalAdditions).toBe(2);
    expect(diff.totalDeletions).toBe(2);
    expect(diff.unifiedDiff).toContain("DevSpace v2");
  });

  it("computes O(D) dirty-only diffs and omits reverted files", () => {
    const diff = computeDirtyWorkspaceDiff({
      workspaceId: "ws_dirty",
      repo: "wyomlabs/devspace",
      baseRef: "main",
      baseSha: "abc1234",
      entries: [
        { path: "reverted.ts", existed: true, baseContent: "same\n", currentContent: "same\n" },
        { path: "modified.ts", existed: true, baseContent: "old\n", currentContent: "new\n" },
        { path: "added.ts", existed: false, baseContent: null, currentContent: "created\n" },
        { path: "deleted.ts", existed: true, baseContent: "gone\n", currentContent: null },
      ],
    });

    expect(diff.files.map((item) => `${item.kind}:${item.path}`)).toEqual([
      "added:added.ts",
      "deleted:deleted.ts",
      "modified:modified.ts",
    ]);
    expect(diff.totalAdditions).toBe(2);
    expect(diff.totalDeletions).toBe(2);
  });

  it("distills noisy GitHub Actions logs into concise error lines", () => {
    const rawLog = [
      "2026-12-12T10:00:00.123456Z ##[group]Run pnpm typecheck",
      "2026-12-12T10:00:01.123456Z Progress: resolved 420, reused 420",
      "2026-12-12T10:00:02.123456Z \u001b[31msrc/server.ts(42,10): error TS2322: Type 'string' is not assignable to type 'number'.\u001b[0m",
      "2026-12-12T10:00:02.223456Z   const count: number = 'oops';",
      "2026-12-12T10:00:03.123456Z ##[error]Process completed with exit code 1.",
    ].join("\n");

    const distilled = distillCiLog(rawLog, { maxLines: 10 });
    expect(distilled).toContain("error TS2322");
    expect(distilled).toContain("Process completed with exit code 1.");
    expect(distilled).not.toContain("Progress: resolved");
    expect(distilled).not.toContain("\u001b[31m");
  });

  it("formats read output with line numbers and heavy binary redirects", () => {
    const formatted = formatReadOutput("line1\nline2\nline3", 2, 1);
    expect(formatted).toContain("   2 | line2");
    expect(formatted).toContain("1 more lines");

    const redirect = formatHeavyBinaryRedirect("pnpm", ["test"]);
    expect(redirect).toContain("devspace verify");
  });

  it("detects repo setup state and parses repo names", () => {
    const state = detectRepoSetupState([
      "AGENTS.md",
      ".github/workflows/ci.yml",
      ".github/workflows/devspace-verify.yml",
    ]);

    expect(state.hasDevspaceWorkflow).toBe(true);
    expect(state.hasAgentsFile).toBe(true);

    const parsed = parseRepoFullName("https://github.com/wyomlabs/devspace.git");
    expect(parsed?.fullName).toBe("wyomlabs/devspace");
  });
});
