import type { WorkspaceMetadata } from "@devspace/core";
import type { GitHubGateway } from "@devspace/github";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { VIRTUAL_SETUP_SKILL_PATH, WorkspaceEngine } from "../src/workspace-engine.ts";

function createFakeGitHubGateway() {
  const pushedRefs: string[] = [];
  const ghCalls: string[][] = [];

  const gateway: GitHubGateway = {
    listRepos: () => Effect.succeed([]),
    hydrateRepo: () =>
      Effect.succeed({
        repo: "wyomlabs/devspace",
        baseRef: "main",
        baseSha: "1111111111111111111111111111111111111111",
        defaultBranch: "main",
        files: new Map<string, string>(),
        skippedFilesCount: 0,
        setupState: {
          hasDevspaceWorkflow: true,
          hasAgentsFile: true,
          workflowPaths: [".github/workflows/devspace-verify.yml"],
          agentsFiles: ["AGENTS.md"],
        },
      }),
    pushChangesToRef: (input) => {
      pushedRefs.push(input.targetRef);

      return Effect.succeed({
        commitSha: "2222222222222222222222222222222222222222",
        ref: input.targetRef,
      });
    },
    verifyShadowRef: (input) =>
      Effect.succeed({
        runId: "998877",
        status: "passed",
        shadowRef: input.shadowRef,
        commitSha: input.commitSha,
        workflowName: "devspace-verify.yml",
        target: input.target,
        htmlUrl: "https://github.com/wyomlabs/devspace/actions/runs/998877",
        summary: "CI passed (devspace-verify.yml).",
        elapsedSeconds: 4,
      }),
    pollVerifyRun: (_repo, runId) =>
      Effect.succeed({
        runId,
        status: "passed",
        shadowRef: "devspace/ws_123",
        commitSha: "2222222222222222222222222222222222222222",
        workflowName: "devspace-verify.yml",
        target: "all",
        summary: "CI passed.",
        elapsedSeconds: 2,
      }),
    executeGh: (request) => {
      ghCalls.push([...request.args]);

      return Effect.succeed({
        stdout: "#42\tOPEN\tfeat/v2\tDevSpace v2 Edge VFS\n",
        stderr: "",
        exitCode: 0,
      });
    },
    gitLogRemote: () => Effect.succeed("11111111 Initial commit (waishnav)\n"),
    gitShowRemote: () => Effect.succeed("commit 11111111\n"),
  };

  return { gateway, pushedRefs, ghCalls };
}

function makeTestWorkspace(): WorkspaceEngine {
  const engine = new WorkspaceEngine();

  const metadata: WorkspaceMetadata = {
    workspaceId: "ws_test123",
    organizationId: "org_test",
    userId: "user_test",
    repo: "wyomlabs/devspace",
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    branchName: "devspace/ws_test123",
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    setupState: {
      hasDevspaceWorkflow: true,
      hasAgentsFile: true,
      workflowPaths: [".github/workflows/devspace-verify.yml"],
      agentsFiles: ["AGENTS.md"],
    },
  };

  const files = new Map<string, string>([
    ["AGENTS.md", "# Agent Guide\nUse devspace verify.\n"],
    ["src/hello.ts", "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n"],
  ]);

  engine.loadFromSnapshot(metadata, files, undefined, false);

  return engine;
}

describe("@devspace/mcp WorkspaceEngine", () => {
  it("supports read, edit, write, virtual setup skill, and diffing", () => {
    const engine = makeTestWorkspace();

    const readText = Effect.runSync(engine.readFile("src/hello.ts"));
    expect(readText).toContain("export function greet");

    const skillText = Effect.runSync(engine.readFile(VIRTUAL_SETUP_SKILL_PATH));
    expect(skillText).toContain("DevSpace Setup Skill");

    Effect.runSync(
      engine.editFile("src/hello.ts", [
        { oldText: "return `Hello, ${name}`;", newText: "return `Hey, ${name}!`;" },
      ]),
    );
    Effect.runSync(engine.writeFile("src/new.ts", "export const v = 2;\n"));

    const diff = engine.getDiff();
    expect(diff.files.length).toBe(2);
    expect(diff.unifiedDiff).toContain("Hey, ${name}!");
  });

  it("executes rg, nl, git status, redirect shims, gh RPC, and devspace verify inside just-bash", async () => {
    const engine = makeTestWorkspace();
    const { gateway, pushedRefs, ghCalls } = createFakeGitHubGateway();

    Effect.runSync(
      engine.editFile("src/hello.ts", [
        { oldText: "Hello", newText: "Welcome" },
      ]),
    );

    const rgRes = await engine.execBash("rg Welcome src", gateway);
    expect(rgRes.exitCode).toBe(0);
    expect(rgRes.stdout).toContain("src/hello.ts:2:");

    const nlRes = await engine.execBash("nl src/hello.ts", gateway);
    expect(nlRes.exitCode).toBe(0);
    expect(nlRes.stdout).toContain("1\texport function greet");

    const redirectRes = await engine.execBash("pnpm test", gateway);
    expect(redirectRes.exitCode).toBe(127);
    expect(redirectRes.stderr).toContain("devspace verify");

    const gitStatus = await engine.execBash("git status -sb", gateway);
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout).toContain(" M src/hello.ts");

    const ghRes = await engine.execBash("gh pr list", gateway);
    expect(ghRes.exitCode).toBe(0);
    expect(ghRes.stdout).toContain("#42");
    expect(ghCalls[0]).toEqual(["pr", "list"]);

    const verifyRes = await engine.execBash("devspace verify typecheck --wait 5", gateway);
    expect(verifyRes.exitCode).toBe(0);
    expect(verifyRes.stdout).toContain("verify: passed");
    expect(pushedRefs).toEqual(["devspace/ws_test123"]);
  });
});
