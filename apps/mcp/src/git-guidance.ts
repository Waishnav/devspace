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

/**
 * A refused form: `form` is a short, argument-free label for telemetry (never the
 * command line), `message` is the line the model reads.
 */
export interface GitRefusal {
  readonly form: string;
  readonly message: string;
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

/**
 * Real `git log` flags the workspace git does not implement. Telemetry names a
 * refused flag only when it is one of these; any other text is `git log <unknown flag>`.
 */
const KNOWN_LOG_FLAGS = new Set([
  ...["-p", "-u", "-S", "-G", "-L", "-g", "-i", "-E", "-F", "-z"],
  ...["--patch", "--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--follow", "--graph", "--all"],
  ...["--since", "--until", "--after", "--before", "--author", "--committer", "--grep", "--reverse", "--merges"],
  ...["--no-merges", "--first-parent", "--decorate", "--abbrev-commit", "--date", "--max-count", "--skip", "--branches"],
  ...["--remotes", "--tags", "--cherry-pick", "--left-right", "--full-history", "--diff-filter", "--relative-date", "--no-patch"],
]);

/** A flag without any glued value: `--grep=x` -> `--grep`, `-Sfoo` -> `-S`. */
function flagName(arg: string): string {
  return arg.startsWith("--") ? (arg.split("=")[0] ?? arg) : arg.slice(0, 2);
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

async function logGuidance(rest: ReadonlyArray<string>, ctx: GitGuidanceContext): Promise<GitRefusal | undefined> {
  const history = `gh api 'repos/${ctx.repo}/commits?path=<path>'`;
  const unsupported = `git log here supports only [-n <count>] [--oneline] [--format=<spec>] [<ref>]`;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";

    if (arg === "--") {
      return { form: "git log -- <path>", message: `${unsupported}, not paths. For a file's history use ${history}.` };
    }

    if (arg.startsWith("-")) {
      if (!isSupportedLogFlag(arg)) {
        return {
          // The flag name only, never its value.
          form: KNOWN_LOG_FLAGS.has(flagName(arg)) ? `git log ${flagName(arg)}` : "git log <unknown flag>",
          message: `${unsupported}; ${arg} is not available. Use git diff for your changes, or ${history} for a file's history.`,
        };
      }

      if (arg === "-n" || arg === "--format" || arg === "--pretty") {
        index += 1;
      }

      continue;
    }

    if (await ctx.isPath(arg)) {
      return {
        form: "git log <path>",
        message: `${unsupported}, not paths. For the history of ${arg} use gh api 'repos/${ctx.repo}/commits?path=${arg}'.`,
      };
    }
  }

  return undefined;
}

export async function unsupportedGitForm(
  args: ReadonlyArray<string>,
  ctx: GitGuidanceContext,
): Promise<GitRefusal | undefined> {
  const [subcommand, ...rest] = stripGlobalOptions(args);
  const depth = `the workspace is a depth-1 clone of ${ctx.baseRef}`;

  switch (subcommand) {
    case "show": {
      const spec = rest.find((arg) => !arg.startsWith("-") && arg.includes(":"));

      if (spec) {
        const colon = spec.indexOf(":");
        const ref = spec.slice(0, colon) || "HEAD";
        const path = spec.slice(colon + 1);

        return {
          form: "git show <ref>:<path>",
          message: `git show <ref>:<path> is not supported. Use the read tool for the working copy, or for another ref: gh api 'repos/${ctx.repo}/contents/${path}?ref=${ref}' | jq -r .content | base64 -d`,
        };
      }

      return undefined;
    }

    case "diff": {
      const range = rest.find((arg) => !arg.startsWith("-") && arg.includes(".."));

      if (range) {
        const [from, to] = range.split(/\.{2,3}/);

        return {
          form: "git diff <a>..<b>",
          message: `git diff <a>..<b> is not supported: ${depth}. Use git diff [--stat] for your changes, or gh api repos/${ctx.repo}/compare/${from || ctx.baseRef}...${to || "HEAD"} for two pushed refs.`,
        };
      }

      return undefined;
    }

    case "log":
      return logGuidance(rest, ctx);
    case "grep":
      return { form: "git grep", message: "git grep is not available; use rg <pattern> [path] (same working tree)." };
    case "blame":
      return { form: "git blame", message: `git blame is not available: ${depth}, so it has no history. For who changed a file use gh api 'repos/${ctx.repo}/commits?path=<path>'.` };
    case "rebase":
      return { form: "git rebase", message: `git rebase is not available: ${depth}, single-branch. Keep committing on the current branch; its PR targets ${ctx.baseRef}.` };
    case "cherry-pick":
      return { form: "git cherry-pick", message: `git cherry-pick is not available: ${depth}, so other commits are not present. Make the change with the edit tool and commit it.` };
    case "worktree":
      return { form: "git worktree", message: "git worktree is not available: a workspace is already one isolated branch. Call open_workspace again for a second branch." };
    case "merge-base":
      return { form: "git merge-base", message: `git merge-base is not available; the merge base is the workspace base, ${ctx.baseRef} at ${ctx.baseSha}.` };
    default:
      return undefined;
  }
}
