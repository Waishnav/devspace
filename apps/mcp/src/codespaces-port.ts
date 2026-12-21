import type { GitHubApiError } from "@devspace/core";
import { createCodespacesClient, type CodespacesClient } from "@devspace/github";
import { Effect } from "effect";
import { z } from "zod";

const GitHubUser = z.object({ id: z.number().int() });

/**
 * The GitHub calls Codespace mode makes, behind one seam so `workerd` tests can
 * substitute a model of GitHub. Production always uses `githubCodespacesPort`.
 */
export interface CodespacesPort {
  readonly client: (token: string) => CodespacesClient;
  /** The GitHub user id a token authenticates as, or null when GitHub rejects it. */
  readonly githubUserIdForToken: (token: string) => Promise<number | null>;
}

export const githubCodespacesPort: CodespacesPort = {
  client: createCodespacesClient,
  githubUserIdForToken: async (token) => {
    // GitHub tokens are visible ASCII; anything else cannot authenticate and would throw inside fetch.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      return null;
    }

    const response = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "devspace-mcp",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    if (!response.ok) {
      return null;
    }

    const user = GitHubUser.safeParse(await response.json());

    return user.success ? user.data.id : null;
  },
};

let activePort: CodespacesPort = githubCodespacesPort;

export function codespacesPort(): CodespacesPort {
  return activePort;
}

/** Tests only: substitute GitHub. Pass null to restore the real port. */
export function setCodespacesPortForTests(port: CodespacesPort | null): void {
  activePort = port ?? githubCodespacesPort;
}

export type GitHubResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: GitHubApiError };

/** Runs one GitHub call to a plain result, so callers branch on `ok` and read `error.status`. */
export async function runGitHub<A>(effect: Effect.Effect<A, GitHubApiError>): Promise<GitHubResult<A>> {
  return Effect.runPromise(
    Effect.match(effect, {
      onFailure: (error): GitHubResult<A> => ({ ok: false, error }),
      onSuccess: (value): GitHubResult<A> => ({ ok: true, value }),
    }),
  );
}
