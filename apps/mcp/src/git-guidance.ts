/**
 * Git forms agents reach for that the workspace git cannot serve. The workspace
 * clone is depth 1 and single-branch, and its git implements only the subcommands
 * and flags in @cloudflare/computer's COMMAND_USAGE. For each form below the
 * workspace refuses up front, with one line naming what works instead: that line
 * is what the model reads at the moment it has to adapt.
 */

export interface GitGuidanceContext {
  /** `owner/name`, for concrete `gh api` alternatives. */
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  /** Whether an argument names a file or directory in the working tree. */
  readonly isPath: (arg: string) => Promise<boolean>;
}

/** Global options that may precede the subcommand: `git -C dir log`, `git --no-pager diff`. */
function stripGlobalOptions(args: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 0;

  while (index < args.length) {
    const arg = args[index] ?? "";

    if (arg === "-C" || arg === "-c") {
      index += 2;
    } else if (arg === "--no-pager" || arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
      index += 1;
    } else {
      break;
    }
  }

  return args.slice(index);
}

/** `git log` flags the workspace git implements; anything else is refused with guidance. */
function isSupportedLogFlag(arg: string): boolean {
  return (
    /^-\d+$/.test(arg) ||
    /^-n\d*$/.test(arg) ||
    arg === "--oneline" ||
    arg === "--format" ||
    arg.startsWith("--format=") ||
    arg === "--pretty" ||
    arg.startsWith("--pretty=")
  );
}

async function logGuidance(rest: ReadonlyArray<string>, ctx: GitGuidanceContext): Promise<string | undefined> {
  const history = `gh api 'repos/${ctx.repo}/commits?path=<path>'`;
  const unsupported = `git log here supports only [-n <count>] [--oneline] [--format=<spec>] [<ref>]`;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";

    if (arg === "--") {
      return `${unsupported}, not paths. For a file's history use ${history}.`;
    }

    if (arg.startsWith("-")) {
      if (!isSupportedLogFlag(arg)) {
        return `${unsupported}; ${arg} is not available. Use git diff for your changes, or ${history} for a file's history.`;
      }

      if (arg === "-n" || arg === "--format" || arg === "--pretty") {
        index += 1;
      }

      continue;
    }

    if (await ctx.isPath(arg)) {
      return `${unsupported}, not paths. For the history of ${arg} use gh api 'repos/${ctx.repo}/commits?path=${arg}'.`;
    }
  }

  return undefined;
}

export async function unsupportedGitForm(
  args: ReadonlyArray<string>,
  ctx: GitGuidanceContext,
): Promise<string | undefined> {
  const [subcommand, ...rest] = stripGlobalOptions(args);
  const depth = `the workspace is a depth-1 clone of ${ctx.baseRef}`;

  switch (subcommand) {
    case "show": {
      const spec = rest.find((arg) => !arg.startsWith("-") && arg.includes(":"));

      if (spec) {
        const colon = spec.indexOf(":");
        const ref = spec.slice(0, colon) || "HEAD";
        const path = spec.slice(colon + 1);

        return `git show <ref>:<path> is not supported. Use the read tool for the working copy, or for another ref: gh api 'repos/${ctx.repo}/contents/${path}?ref=${ref}' | jq -r .content | base64 -d`;
      }

      return undefined;
    }

    case "diff": {
      const range = rest.find((arg) => !arg.startsWith("-") && arg.includes(".."));

      if (range) {
        const [from, to] = range.split(/\.{2,3}/);

        return `git diff <a>..<b> is not supported: ${depth}. Use git diff [--stat] for your changes, or gh api repos/${ctx.repo}/compare/${from || ctx.baseRef}...${to || "HEAD"} for two pushed refs.`;
      }

      return undefined;
    }

    case "log":
      return logGuidance(rest, ctx);
    case "grep":
      return "git grep is not available; use rg <pattern> [path] (same working tree).";
    case "blame":
      return `git blame is not available: ${depth}, so it has no history. For who changed a file use gh api 'repos/${ctx.repo}/commits?path=<path>'.`;
    case "rebase":
      return `git rebase is not available: ${depth}, single-branch. Keep committing on the current branch; its PR targets ${ctx.baseRef}.`;
    case "cherry-pick":
      return `git cherry-pick is not available: ${depth}, so other commits are not present. Make the change with the edit tool and commit it.`;
    case "worktree":
      return "git worktree is not available: a workspace is already one isolated branch. Call open_workspace again for a second branch.";
    case "merge-base":
      return `git merge-base is not available; the merge base is the workspace base, ${ctx.baseRef} at ${ctx.baseSha}.`;
    default:
      return undefined;
  }
}
