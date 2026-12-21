import { GitHubApiError, parseRepoFullName } from "@devspace/core";
import { blake2b } from "@noble/hashes/blake2.js";
import { Effect } from "effect";
import { RequestError } from "octokit";
import { createWorkerOctokit } from "./client.ts";
import nacl from "tweetnacl";

/**
 * GitHub Codespaces REST client for a GitHub App user token (`ghu_*`).
 *
 * Lifecycle calls need the app's `codespaces` and `codespaces_lifecycle_admin`
 * repository permissions. User Codespace secrets need the separate
 * `codespaces_user_secrets` account permission.
 */

export type CodespaceState =
  | "Unknown"
  | "Created"
  | "Queued"
  | "Provisioning"
  | "Available"
  | "Awaiting"
  | "Unavailable"
  | "Deleted"
  | "Moved"
  | "Shutdown"
  | "Archived"
  | "Starting"
  | "ShuttingDown"
  | "Failed"
  | "Exporting"
  | "Updating"
  | "Rebuilding";

export interface Codespace {
  readonly name: string;
  readonly displayName: string | null;
  readonly state: CodespaceState;
  readonly repoFullName: string;
  readonly ref: string | null;
  readonly machine: string | null;
  readonly devcontainerPath: string | null;
  readonly idleTimeoutMinutes: number | null;
  readonly retentionPeriodMinutes: number | null;
  readonly webUrl: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

export interface CreateRepoCodespaceInput {
  readonly repo: string;
  readonly ref: string;
  readonly devcontainerPath?: string;
  /** Marks the Codespace as DevSpace's, so it can be found again among the user's own (max 48 chars). */
  readonly displayName?: string;
  readonly machine: string;
  readonly idleTimeoutMinutes: number;
  readonly retentionPeriodMinutes: number;
}

export interface SetUserCodespaceSecretInput {
  readonly secretName: string;
  readonly plaintextValue: string;
  readonly selectedRepositoryIds: ReadonlyArray<number>;
}

export interface CodespacesClient {
  readonly listRepoCodespaces: (repo: string) => Effect.Effect<ReadonlyArray<Codespace>, GitHubApiError>;
  readonly createRepoCodespace: (input: CreateRepoCodespaceInput) => Effect.Effect<Codespace, GitHubApiError>;
  readonly getCodespace: (name: string) => Effect.Effect<Codespace, GitHubApiError>;
  readonly startCodespace: (name: string) => Effect.Effect<Codespace, GitHubApiError>;
  readonly stopCodespace: (name: string) => Effect.Effect<Codespace, GitHubApiError>;
  readonly deleteCodespace: (name: string) => Effect.Effect<void, GitHubApiError>;
  readonly setUserCodespaceSecret: (input: SetUserCodespaceSecretInput) => Effect.Effect<void, GitHubApiError>;
  readonly deleteUserCodespaceSecret: (secretName: string) => Effect.Effect<void, GitHubApiError>;
}

// The subset of GitHub's codespace payload DevSpace reads.
interface GitHubCodespace {
  readonly name: string;
  readonly display_name?: string | null;
  readonly state: string;
  readonly repository: { readonly full_name: string };
  readonly git_status?: { readonly ref?: string };
  readonly machine?: { readonly name: string } | null;
  readonly devcontainer_path?: string | null;
  readonly idle_timeout_minutes?: number | null;
  readonly retention_period_minutes?: number | null;
  readonly web_url: string;
  readonly created_at: string;
  readonly last_used_at: string;
}

function toCodespace(data: GitHubCodespace): Codespace {
  return {
    name: data.name,
    displayName: data.display_name ?? null,
    // SAFETY: GitHub documents `state` as this closed enum.
    state: data.state as CodespaceState,
    repoFullName: data.repository.full_name,
    ref: data.git_status?.ref ?? null,
    machine: data.machine?.name ?? null,
    devcontainerPath: data.devcontainer_path ?? null,
    idleTimeoutMinutes: data.idle_timeout_minutes ?? null,
    retentionPeriodMinutes: data.retention_period_minutes ?? null,
    webUrl: data.web_url,
    createdAt: data.created_at,
    lastUsedAt: data.last_used_at,
  };
}

// GitHub tokens are visible ASCII; anything else can never authenticate and would fail inside fetch.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

const REDACTED = "[redacted]";

// Callers log these errors, and the HTTP layer can echo the Authorization header into a message.
// Repeat until gone: a replacement can splice a new occurrence. Each pass shrinks the message
// when the token is longer than the marker, as every real token is, so the loop ends.
function redactToken(message: string, token: string): string {
  if (token.length <= REDACTED.length) {
    return token.length === 0 ? message : message.replaceAll(token, REDACTED);
  }

  let redacted = message;

  while (redacted.includes(token)) {
    redacted = redacted.replaceAll(token, REDACTED);
  }

  return redacted;
}

function toCodespacesError(operation: string, cause: Error | string, token: string): GitHubApiError {
  if (!(cause instanceof RequestError)) {
    return new GitHubApiError({ operation, message: redactToken(cause instanceof Error ? cause.message : cause, token) });
  }

  // GitHub names the app permission a 403 lacks; the caller cannot fix it, the app owner can.
  const accepted = cause.response?.headers["x-accepted-github-permissions"];
  const detail = cause.status === 403 && accepted ? ` The GitHub App needs the permission: ${accepted}.` : "";

  return new GitHubApiError({ operation, status: cause.status, message: redactToken(`${cause.message}${detail}`, token) });
}

function requireRepo(repo: string): { readonly owner: string; readonly name: string } {
  const parsed = parseRepoFullName(repo);

  if (!parsed) {
    throw new Error(`Invalid repo identifier "${repo}". Expected "owner/repo".`);
  }

  return parsed;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/**
 * libsodium `crypto_box_seal`: an anonymous sender encrypts to a Curve25519 public key.
 * Output is `ephemeralPublicKey || crypto_box(message, blake2b-24(ephemeralPublicKey || publicKey))`.
 * Pure JS so it runs in workerd, which cannot compile libsodium's wasm at runtime.
 */
export function sealBox(message: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
  if (recipientPublicKey.length !== nacl.box.publicKeyLength) {
    throw new Error(`Expected a ${nacl.box.publicKeyLength}-byte public key, got ${recipientPublicKey.length}.`);
  }

  const ephemeral = nacl.box.keyPair();
  const nonceInput = new Uint8Array(ephemeral.publicKey.length + recipientPublicKey.length);
  nonceInput.set(ephemeral.publicKey, 0);
  nonceInput.set(recipientPublicKey, ephemeral.publicKey.length);
  const nonce = blake2b(nonceInput, { dkLen: nacl.box.nonceLength });

  const boxed = nacl.box(message, nonce, recipientPublicKey, ephemeral.secretKey);
  ephemeral.secretKey.fill(0);

  const sealed = new Uint8Array(ephemeral.publicKey.length + boxed.length);
  sealed.set(ephemeral.publicKey, 0);
  sealed.set(boxed, ephemeral.publicKey.length);

  return sealed;
}

/** Encrypts a secret value the way GitHub's secrets APIs expect: base64 sealed box to a base64 key. */
export function sealGitHubSecret(plaintextValue: string, publicKeyBase64: string): string {
  return encodeBase64(sealBox(new TextEncoder().encode(plaintextValue), decodeBase64(publicKeyBase64)));
}

export function createCodespacesClient(token: string): CodespacesClient {
  const octokit = createWorkerOctokit(token);
  const tokenIsHeaderSafe = HEADER_SAFE_TOKEN.test(token);

  const run = <A>(operation: string, request: () => Promise<A>): Effect.Effect<A, GitHubApiError> => {
    // Reject before Octokit sees it: fetch would fail on the header with the token in its message.
    if (!tokenIsHeaderSafe) {
      return Effect.fail(
        new GitHubApiError({ operation, message: "The GitHub token is not a valid HTTP header value." }),
      );
    }

    return Effect.tryPromise({
      try: request,
      catch: (err) => toCodespacesError(operation, err instanceof Error ? err : String(err), token),
    });
  };

  return {
    listRepoCodespaces: (repo) =>
      run("listRepoCodespaces", async () => {
        const { owner, name } = requireRepo(repo);

        const codespaces = await octokit.paginate(octokit.rest.codespaces.listInRepositoryForAuthenticatedUser, {
          owner,
          repo: name,
          per_page: 100,
        });

        return codespaces.map(toCodespace);
      }),

    createRepoCodespace: (input) =>
      run("createRepoCodespace", async () => {
        const { owner, name } = requireRepo(input.repo);

        const response = await octokit.rest.codespaces.createWithRepoForAuthenticatedUser({
          owner,
          repo: name,
          ref: input.ref,
          machine: input.machine,
          idle_timeout_minutes: input.idleTimeoutMinutes,
          retention_period_minutes: input.retentionPeriodMinutes,
          // Undefined fields are dropped from the JSON body, so GitHub picks the default devcontainer.
          devcontainer_path: input.devcontainerPath,
          display_name: input.displayName,
        });

        return toCodespace(response.data);
      }),

    getCodespace: (name) =>
      run("getCodespace", async () => {
        const response = await octokit.rest.codespaces.getForAuthenticatedUser({ codespace_name: name });

        return toCodespace(response.data);
      }),

    // Start and stop return immediately; `state` reports the transition, so poll getCodespace for the result.
    startCodespace: (name) =>
      run("startCodespace", async () => {
        const response = await octokit.rest.codespaces.startForAuthenticatedUser({ codespace_name: name });

        return toCodespace(response.data);
      }),

    stopCodespace: (name) =>
      run("stopCodespace", async () => {
        const response = await octokit.rest.codespaces.stopForAuthenticatedUser({ codespace_name: name });

        return toCodespace(response.data);
      }),

    deleteCodespace: (name) =>
      run("deleteCodespace", async () => {
        await octokit.rest.codespaces.deleteForAuthenticatedUser({ codespace_name: name });
      }),

    setUserCodespaceSecret: (input) =>
      run("setUserCodespaceSecret", async () => {
        const key = await octokit.rest.codespaces.getPublicKeyForAuthenticatedUser();

        await octokit.rest.codespaces.createOrUpdateSecretForAuthenticatedUser({
          secret_name: input.secretName,
          encrypted_value: sealGitHubSecret(input.plaintextValue, key.data.key),
          key_id: key.data.key_id,
          selected_repository_ids: [...input.selectedRepositoryIds],
        });
      }),

    deleteUserCodespaceSecret: (secretName) =>
      run("deleteUserCodespaceSecret", async () => {
        await octokit.rest.codespaces.deleteSecretForAuthenticatedUser({ secret_name: secretName });
      }),
  };
}
