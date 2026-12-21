import { VERIFY_SHADOW_REF_PREFIX } from "@devspace/core";

/** What a workspace `git push` will do: push local branch `localRef` to `remoteRef` on origin. */
export type GitPushPlan =
  | { readonly ok: true; readonly localRef: string; readonly remoteRef: string; readonly force: boolean }
  | { readonly ok: false; readonly message: string };

const SUPPORTED =
  "Supported: git push [-f|--force] [-u|--set-upstream] [origin [<branch> | HEAD | [+]<src>:<dst>]].";

const refuse = (what: string): GitPushPlan => ({ ok: false, message: `git push refused: ${what}. ${SUPPORTED}` });

const branchName = (ref: string) => ref.replace(/^refs\/heads\//, "");

/**
 * Reads the arguments after `git push` into exactly what will be pushed, or a refusal. The
 * workspace git pushes one branch to origin; anything it cannot do as written is refused rather
 * than replaced by the default.
 */
export function planGitPush(args: ReadonlyArray<string>, currentBranch: string): GitPushPlan {
  let force = false;
  const positionals: string[] = [];

  for (const arg of args) {
    if (arg === "-f" || arg === "--force") {
      force = true;
    } else if (arg === "-u" || arg === "--set-upstream") {
      // Upstream tracking has no effect in the workspace; pushing is the same.
    } else if (arg.startsWith("-")) {
      return refuse(`${arg.split("=")[0]} is not supported`);
    } else {
      positionals.push(arg);
    }
  }

  const [remote, refspec, ...extra] = positionals;

  if (extra.length > 0) {
    return refuse("only one refspec per push");
  }

  if (remote !== undefined && remote !== "origin") {
    return refuse(`the only remote is origin, not "${remote}"`);
  }

  let localRef = currentBranch;
  let remoteRef = currentBranch;

  if (refspec !== undefined) {
    const forced = refspec.startsWith("+");
    const spec = forced ? refspec.slice(1) : refspec;
    const [src = "", dst, ...rest] = spec.split(":");

    if (rest.length > 0 || src.length === 0 || dst === "") {
      return refuse(`"${refspec}" is not a branch refspec (deleting remote branches is not supported)`);
    }

    if (/^refs\/(?!heads\/)/.test(src) || (dst !== undefined && /^refs\/(?!heads\/)/.test(dst))) {
      return refuse(`"${refspec}" names a ref that is not a branch`);
    }

    localRef = src === "HEAD" ? currentBranch : branchName(src);
    remoteRef = dst === undefined ? localRef : branchName(dst);
    force ||= forced;
  }

  if (remoteRef.startsWith(VERIFY_SHADOW_REF_PREFIX)) {
    return {
      ok: false,
      message: `git push refused: branches under ${VERIFY_SHADOW_REF_PREFIX} are reserved for devspace verify. Push to another branch.`,
    };
  }

  return { ok: true, localRef, remoteRef, force };
}
