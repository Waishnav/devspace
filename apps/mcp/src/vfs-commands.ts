import {
  HEAVY_BINARY_NAMES,
  formatHeavyBinaryRedirect,
  type WorkspaceDiffSummary,
  type WorkspaceMetadata,
} from "@devspace/core";
import type { GitHubGateway } from "@devspace/github";
import { Effect } from "effect";
import { defineCommand, type Command } from "just-bash";

export interface VfsCommandContext {
  readonly getMetadata: () => WorkspaceMetadata;
  readonly getCurrentFiles: () => ReadonlyMap<string, string>;
  readonly getDiff: () => WorkspaceDiffSummary;
  readonly setBranchName: (branchName: string) => void;
  readonly restoreFile: (filePath: string) => boolean;
  readonly github: GitHubGateway | null;
}

function createRedirectCommands(): Command[] {
  const commands: Command[] = [];

  for (const binaryName of HEAVY_BINARY_NAMES) {
    commands.push(
      defineCommand(binaryName, async (args) => ({
        stdout: "",
        stderr: `${formatHeavyBinaryRedirect(binaryName, args)}\n`,
        exitCode: 127,
      })),
    );
  }

  return commands;
}

function createRgCommand(ctx: VfsCommandContext): Command {
  return defineCommand("rg", async (args) => {
    let ignoreCase = false;
    let filesOnly = false;
    let listFiles = false;
    let fixedStrings = false;
    const positionals: string[] = [];

    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index] ?? "";

      if (arg === "-i" || arg === "--ignore-case") {
        ignoreCase = true;
      } else if (arg === "-l" || arg === "--files-with-matches") {
        filesOnly = true;
      } else if (arg === "--files") {
        listFiles = true;
      } else if (arg === "-F" || arg === "--fixed-strings") {
        fixedStrings = true;
      } else if (arg === "-n" || arg === "--line-number" || arg === "--no-heading") {
        continue;
      } else if ((arg === "-g" || arg === "--glob" || arg === "-t" || arg === "--type") && index + 1 < args.length) {
        index += 1;
      } else if (!arg.startsWith("-")) {
        positionals.push(arg);
      }
    }

    const files = ctx.getCurrentFiles();
    const sortedPaths = Array.from(files.keys()).sort();

    if (listFiles) {
      const prefix = positionals[0]?.replace(/^\.\/?/, "") ?? "";
      const matched: string[] = [];

      for (const filePath of sortedPaths) {
        if (prefix.length === 0 || filePath.startsWith(prefix)) {
          matched.push(filePath);
        }
      }

      return { stdout: matched.length > 0 ? `${matched.join("\n")}\n` : "", stderr: "", exitCode: 0 };
    }

    const pattern = positionals[0];

    if (!pattern) {
      return { stdout: "", stderr: "Usage: rg [options] <pattern> [path]\n", exitCode: 2 };
    }

    const pathFilter = positionals[1]?.replace(/^\.\/?/, "") ?? "";
    let regex: RegExp;

    try {
      const escaped = fixedStrings ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
      regex = new RegExp(escaped, ignoreCase ? "i" : "");
    } catch {
      return { stdout: "", stderr: `rg: invalid regex pattern "${pattern}"\n`, exitCode: 2 };
    }

    const matches: string[] = [];

    for (const filePath of sortedPaths) {
      if (pathFilter.length > 0 && !filePath.startsWith(pathFilter)) {
        continue;
      }

      const content = files.get(filePath) ?? "";
      const lines = content.split("\n");

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const line = lines[lineIdx] ?? "";

        if (regex.test(line)) {
          if (filesOnly) {
            matches.push(filePath);
            break;
          }

          matches.push(`${filePath}:${lineIdx + 1}:${line}`);

          if (matches.length >= 200) {
            break;
          }
        }
      }

      if (matches.length >= 200) {
        break;
      }
    }

    return {
      stdout: matches.length > 0 ? `${matches.join("\n")}\n` : "",
      stderr: "",
      exitCode: matches.length > 0 ? 0 : 1,
    };
  });
}

function createNlCommand(ctx: VfsCommandContext): Command {
  return defineCommand("nl", async (args, bashCtx) => {
    const fileArgs: string[] = [];

    for (const arg of args) {
      if (!arg.startsWith("-")) {
        fileArgs.push(arg);
      }
    }

    let sourceText = "";

    if (fileArgs.length === 0) {
      sourceText = String(bashCtx.stdin);
    } else {
      const target = (fileArgs[0] ?? "").replace(/^\.\/?/, "");
      const content = ctx.getCurrentFiles().get(target);

      if (content === undefined) {
        return { stdout: "", stderr: `nl: ${target}: No such file\n`, exitCode: 1 };
      }

      sourceText = content;
    }

    const lines = sourceText.split("\n");
    const numbered: string[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      numbered.push(`${String(index + 1).padStart(6, " ")}\t${lines[index] ?? ""}`);
    }

    return { stdout: `${numbered.join("\n")}\n`, stderr: "", exitCode: 0 };
  });
}

function createGitCommand(ctx: VfsCommandContext): Command {
  return defineCommand("git", async (args) => {
    const subcommand = args[0] ?? "";
    const meta = ctx.getMetadata();
    const diff = ctx.getDiff();

    if (subcommand === "status") {
      const shortMode = args.includes("-s") || args.includes("--short") || args.includes("-sb");

      if (shortMode) {
        const lines: string[] = [`## ${meta.branchName}...origin/${meta.baseRef}`];

        for (const change of diff.files) {
          const code = change.kind === "added" ? "??" : change.kind === "deleted" ? " D" : " M";
          lines.push(`${code} ${change.path}`);
        }

        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }

      const lines = [
        `On branch ${meta.branchName} (base ${meta.baseRef} @ ${meta.baseSha.slice(0, 8)})`,
      ];

      if (diff.files.length === 0) {
        lines.push("nothing to commit, working tree clean");
      } else {
        lines.push("Changes in Edge VFS:");

        for (const change of diff.files) {
          lines.push(`  ${change.kind.padEnd(9, " ")} ${change.path} (+${change.additions} -${change.deletions})`);
        }
      }

      return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "diff") {
      if (args.includes("--stat")) {
        const lines: string[] = [];

        for (const change of diff.files) {
          lines.push(` ${change.path} | +${change.additions} -${change.deletions}`);
        }

        lines.push(
          ` ${diff.files.length} files changed, ${diff.totalAdditions} insertions(+), ${diff.totalDeletions} deletions(-)`,
        );

        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }

      return { stdout: diff.unifiedDiff.length > 0 ? `${diff.unifiedDiff}\n` : "", stderr: "", exitCode: 0 };
    }

    if (subcommand === "branch") {
      if (args.includes("--show-current")) {
        return { stdout: `${meta.branchName}\n`, stderr: "", exitCode: 0 };
      }

      return { stdout: `* ${meta.branchName}\n  ${meta.baseRef}\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "checkout" || subcommand === "switch") {
      const createFlagIndex = args.findIndex((arg) => arg === "-b" || arg === "-c");

      const nextBranch =
        createFlagIndex !== -1 ? args[createFlagIndex + 1] : args[1];

      if (!nextBranch || nextBranch.startsWith("-")) {
        return { stdout: "", stderr: `Usage: git ${subcommand} [-b] <branch>\n`, exitCode: 1 };
      }

      ctx.setBranchName(nextBranch);

      return { stdout: `Switched to branch '${nextBranch}'\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "rev-parse") {
      if (args.includes("--abbrev-ref")) {
        return { stdout: `${meta.branchName}\n`, stderr: "", exitCode: 0 };
      }

      return { stdout: `${meta.baseSha}\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "restore") {
      const target = args[1]?.replace(/^\.\/?/, "");

      if (!target) {
        return { stdout: "", stderr: "Usage: git restore <path>\n", exitCode: 1 };
      }

      const restored = ctx.restoreFile(target);

      if (!restored) {
        return { stdout: "", stderr: `git restore: "${target}" not found in base snapshot\n`, exitCode: 1 };
      }

      return { stdout: `Restored ${target}\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "add") {
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    if (subcommand === "commit") {
      const messageIdx = args.findIndex((arg) => arg === "-m");
      const message = messageIdx !== -1 ? (args[messageIdx + 1] ?? "DevSpace VFS update") : "DevSpace VFS update";

      if (diff.files.length === 0) {
        return { stdout: "nothing to commit, working tree clean\n", stderr: "", exitCode: 0 };
      }

      return {
        stdout: `[${meta.branchName}] Ready to push ${diff.files.length} changed file(s): "${message}". Run "git push" to publish this branch to GitHub.\n`,
        stderr: "",
        exitCode: 0,
      };
    }

    if (subcommand === "push") {
      if (!ctx.github) {
        return {
          stdout: "",
          stderr: "git push requires an authenticated GitHub token.\n",
          exitCode: 1,
        };
      }

      if (diff.files.length === 0) {
        return { stdout: "Everything up-to-date.\n", stderr: "", exitCode: 0 };
      }

      const message = meta.task ? `devspace: ${meta.task}` : `devspace: update ${meta.branchName}`;

      const result = await Effect.runPromiseExit(
        ctx.github.pushChangesToRef({
          repo: meta.repo,
          baseSha: meta.baseSha,
          targetRef: meta.branchName,
          changes: diff.files,
          currentFiles: ctx.getCurrentFiles(),
          commitMessage: message,
          force: args.includes("--force") || args.includes("-f"),
        }),
      );

      if (result._tag === "Failure") {
        return { stdout: "", stderr: `git push failed: ${String(result.cause)}\n`, exitCode: 1 };
      }

      return {
        stdout: `Pushed ${result.value.commitSha.slice(0, 8)} to origin/${result.value.ref}\n`,
        stderr: "",
        exitCode: 0,
      };
    }

    if (subcommand === "log") {
      if (!ctx.github) {
        return {
          stdout: `${meta.baseSha.slice(0, 8)} (hydrated base ${meta.baseRef})\n`,
          stderr: "",
          exitCode: 0,
        };
      }

      const limitIdx = args.findIndex((arg) => arg === "-n");
      const limit = limitIdx !== -1 ? Number(args[limitIdx + 1] ?? "10") : 10;

      const result = await Effect.runPromiseExit(
        ctx.github.gitLogRemote(meta.repo, meta.baseRef, Number.isFinite(limit) ? limit : 10),
      );

      if (result._tag === "Failure") {
        return { stdout: "", stderr: `git log failed: ${String(result.cause)}\n`, exitCode: 1 };
      }

      return { stdout: result.value, stderr: "", exitCode: 0 };
    }

    if (subcommand === "show") {
      const spec = args[1] ?? meta.baseSha;

      if (!ctx.github) {
        return { stdout: "", stderr: "git show remote requires an authenticated GitHub token.\n", exitCode: 1 };
      }

      const result = await Effect.runPromiseExit(ctx.github.gitShowRemote(meta.repo, spec));

      if (result._tag === "Failure") {
        return { stdout: "", stderr: `git show failed: ${String(result.cause)}\n`, exitCode: 1 };
      }

      return { stdout: result.value, stderr: "", exitCode: 0 };
    }

    return {
      stdout: "",
      stderr: `Unsupported git subcommand "${subcommand}" in Edge VFS. Supported: status, diff, branch, checkout, switch, rev-parse, restore, add, commit, push, log, show.\n`,
      exitCode: 1,
    };
  });
}

function createGhCommand(ctx: VfsCommandContext): Command {
  return defineCommand("gh", async (args, bashCtx) => {
    if (!ctx.github) {
      return {
        stdout: "",
        stderr: "gh requires an authenticated GitHub token on the DevSpace host.\n",
        exitCode: 1,
      };
    }

    const meta = ctx.getMetadata();

    const result = await Effect.runPromiseExit(
      ctx.github.executeGh({
        args,
        repo: meta.repo,
        branch: meta.branchName,
        baseRef: meta.baseRef,
        stdin: String(bashCtx.stdin),
      }),
    );

    if (result._tag === "Failure") {
      return { stdout: "", stderr: `gh failed: ${String(result.cause)}\n`, exitCode: 1 };
    }

    return result.value;
  });
}

function createDevspaceCommand(ctx: VfsCommandContext): Command {
  return defineCommand("devspace", async (args) => {
    const subcommand = args[0] ?? "status";
    const meta = ctx.getMetadata();
    const diff = ctx.getDiff();

    if (subcommand === "status") {
      const lines = [
        `workspace: ${meta.workspaceId}`,
        `repo: ${meta.repo}`,
        `base: ${meta.baseRef} (${meta.baseSha.slice(0, 8)})`,
        `branch: ${meta.branchName}`,
        `dirty_files: ${diff.files.length} (+${diff.totalAdditions} -${diff.totalDeletions})`,
        `ci_workflow: ${meta.setupState.hasDevspaceWorkflow ? ".github/workflows/devspace-verify.yml (configured)" : "not configured (use devspace-setup skill)"}`,
      ];

      return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
    }

    if (subcommand === "verify") {
      if (!ctx.github) {
        return {
          stdout: "",
          stderr: "devspace verify requires an authenticated GitHub token on the DevSpace host.\n",
          exitCode: 1,
        };
      }

      const resumeIdx = args.indexOf("--resume");
      const waitIdx = args.indexOf("--wait");
      const waitSeconds = waitIdx !== -1 ? Number(args[waitIdx + 1] ?? "20") : 20;
      const boundedWait = Number.isFinite(waitSeconds) ? Math.max(0, Math.min(25, waitSeconds)) : 20;

      if (resumeIdx !== -1) {
        const runId = args[resumeIdx + 1] ?? "";

        if (runId.length === 0) {
          return { stdout: "", stderr: "Usage: devspace verify --resume <run_id>\n", exitCode: 1 };
        }

        const polled = await Effect.runPromiseExit(
          ctx.github.pollVerifyRun(meta.repo, runId, boundedWait),
        );

        if (polled._tag === "Failure") {
          return { stdout: "", stderr: `devspace verify --resume failed: ${String(polled.cause)}\n`, exitCode: 1 };
        }

        const run = polled.value;

        const lines = [
          `verify: ${run.status} (run ${run.runId}, ${run.elapsedSeconds}s)`,
          run.summary,
          run.htmlUrl ? `url: ${run.htmlUrl}` : "",
          run.distilledLog ? `\n${run.distilledLog}` : "",
        ].filter((line) => line.length > 0);

        return {
          stdout: `${lines.join("\n")}\n`,
          stderr: "",
          exitCode: run.status === "failed" ? 1 : 0,
        };
      }

      const targetArg = args[1] && !args[1].startsWith("-") ? args[1] : "all";
      const shadowRef = `devspace/${meta.workspaceId}`;

      const pushResult = await Effect.runPromiseExit(
        ctx.github.pushChangesToRef({
          repo: meta.repo,
          baseSha: meta.baseSha,
          targetRef: shadowRef,
          changes: diff.files,
          currentFiles: ctx.getCurrentFiles(),
          commitMessage: `devspace verify (${targetArg})`,
          force: true,
        }),
      );

      if (pushResult._tag === "Failure") {
        return {
          stdout: "",
          stderr: `Failed to push shadow ref ${shadowRef}: ${String(pushResult.cause)}\n`,
          exitCode: 1,
        };
      }

      const verifyResult = await Effect.runPromiseExit(
        ctx.github.verifyShadowRef({
          repo: meta.repo,
          shadowRef,
          commitSha: pushResult.value.commitSha,
          target: targetArg,
          hasDevspaceWorkflow: meta.setupState.hasDevspaceWorkflow,
          waitSeconds: boundedWait,
        }),
      );

      if (verifyResult._tag === "Failure") {
        return {
          stdout: "",
          stderr: `devspace verify dispatch failed: ${String(verifyResult.cause)}\n`,
          exitCode: 1,
        };
      }

      const run = verifyResult.value;

      const lines = [
        `verify: ${run.status} | ref=${run.shadowRef} | sha=${run.commitSha.slice(0, 8)} | run=${run.runId}`,
        run.summary,
        run.htmlUrl ? `url: ${run.htmlUrl}` : "",
        run.distilledLog ? `\n${run.distilledLog}` : "",
      ].filter((line) => line.length > 0);

      return {
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
        exitCode: run.status === "failed" ? 1 : 0,
      };
    }

    return {
      stdout: "",
      stderr: "Usage: devspace status | devspace verify [target] [--wait 20] | devspace verify --resume <run_id>\n",
      exitCode: 1,
    };
  });
}

export function buildVfsCommands(ctx: VfsCommandContext): Command[] {
  return [
    createRgCommand(ctx),
    createNlCommand(ctx),
    createGitCommand(ctx),
    createGhCommand(ctx),
    createDevspaceCommand(ctx),
    ...createRedirectCommands(),
  ];
}
