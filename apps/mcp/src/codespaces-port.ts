import type { GitHubApiError } from "@devspace/core";
import { createCodespacesClient, createWorkerOctokit, type CodespacesClient } from "@devspace/github";
import { Effect } from "effect";
import { z } from "zod";

const GitHubUser = z.object({ id: z.number().int() });

/** GitHub tokens are visible ASCII; anything else cannot authenticate and would throw inside fetch. */
const TOKEN_TEXT = /^[\x21-\x7e]+$/;

/**
 * The GitHub calls Codespace mode makes, behind one seam so `workerd` tests can
 * substitute a model of GitHub. Production always uses `githubCodespacesPort`.
 */
export interface CodespacesPort {
  readonly client: (token: string) => CodespacesClient;
  /** The GitHub user id a token authenticates as, or null when GitHub rejects it. */
  readonly githubUserIdForToken: (token: string) => Promise<number | null>;
  /**
   * Whether this token itself can write the repository's contents: true or false as GitHub answered,
   * null when GitHub could not be asked. A Codespace's built-in token is scoped to its own repository,
   * so a token from any other Codespace answers false (403, or 404 for a private repository).
   */
  readonly canPushTo: (token: string, repoFullName: string) => Promise<boolean | null>;
}

export const githubCodespacesPort: CodespacesPort = {
  client: createCodespacesClient,
  githubUserIdForToken: async (token) => {
    if (!TOKEN_TEXT.test(token)) {
      return null;
    }

    try {
      const user = GitHubUser.safeParse((await createWorkerOctokit(token).rest.users.getAuthenticated()).data);

      return user.success ? user.data.id : null;
    } catch {
      // Any refusal (401, 403, network) means the token does not authenticate a runner.
      return null;
    }
  },
  canPushTo: async (token, repoFullName) => {
    const [owner, repo] = repoFullName.split("/");

    if (!TOKEN_TEXT.test(token) || !owner || !repo) {
      return false;
    }

    // A write that cannot succeed: an empty blob is invalid, so nothing is ever created. GitHub
    // checks the token's own access first: 422 means it could have written, 403 or 404 that it
    // cannot. `GET /repos/{repo}`'s `permissions` will not do: it reports the user's permissions,
    // and a Codespace's token sees `push: true` on every repository its user can push to (seen live).
    const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "devspace-mcp" },
      body: "{}",
    }).catch(() => null);

    if (response === null) {
      return null;
    }

    await response.body?.cancel();

    if (response.status === 422) {
      return true;
    }

    return response.status === 401 || response.status === 403 || response.status === 404 ? false : null;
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
