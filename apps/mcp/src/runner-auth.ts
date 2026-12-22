import { account, createDb } from "@devspace/db";
import { and, eq } from "drizzle-orm";
import { codespacesPort, runGitHub } from "./codespaces-port.ts";
import type { WorkerEnv } from "./env.ts";
import type { CodespaceState } from "@devspace/github";
import { buildRepoRunnerKey, DEVSPACE_CODESPACE_DISPLAY_NAME, RUNNER_CONNECT_HEADERS } from "./repo-runner-rpc.ts";
import { logCostEvent } from "./telemetry.ts";

export type RunnerAuthResult =
  | { readonly ok: true; readonly userId: string; readonly repo: string; readonly codespaceName: string }
  | { readonly ok: false; readonly status: 400 | 401 | 403 | 409 | 503; readonly error: string };

const CODESPACE_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,255}$/;

/** States in which a Codespace's container runs, so a runner inside it can exist. */
const RUNNER_STATES: ReadonlySet<CodespaceState> = new Set(["Available", "Starting", "Updating", "Rebuilding"]);

/**
 * Authenticates a runner without any secret DevSpace provisions or stores.
 *
 * The runner presents the `GITHUB_TOKEN` GitHub puts in every Codespace (as
 * `DEVSPACE_RUNNER_TOKEN`) and its `CODESPACE_NAME`:
 * 1. `GET /user` with that token names the GitHub user;
 * 2. that GitHub user maps to a DevSpace user through the stored sign-in account;
 * 3. the DevSpace user's own app token reads `GET /user/codespaces/{name}`, which
 *    only succeeds for a Codespace that user owns and names its repository; it must be
 *    DevSpace's own Codespace (its display name) and running;
 * 4. the presented token itself must be able to push to that repository. A Codespace's
 *    token is scoped to its own repository, so another of the user's Codespaces (say one
 *    running untrusted code on a public fork) cannot pose as this one's runner. A command
 *    inside this same Codespace can still read its token: accepted, it already has the files.
 *
 * RepoRunnerDO then accepts only the Codespace it created or adopted, by name.
 *
 * A provisioned per-user secret could replace this function without touching
 * the route or RepoRunnerDO.
 */
export async function authenticateRunner(env: WorkerEnv, request: Request): Promise<RunnerAuthResult> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  const codespaceName = request.headers.get(RUNNER_CONNECT_HEADERS.codespaceName)?.trim() ?? "";

  if (token.length === 0) {
    return { ok: false, status: 401, error: "Missing runner token." };
  }

  if (!CODESPACE_NAME.test(codespaceName)) {
    return { ok: false, status: 400, error: "Missing or invalid X-Codespace-Name." };
  }

  const port = codespacesPort();
  const githubUserId = await port.githubUserIdForToken(token).catch(() => null);

  if (githubUserId === null) {
    return { ok: false, status: 401, error: "GitHub rejected the runner token." };
  }

  const rows = await createDb(env.DB)
    .select({ userId: account.userId, accessToken: account.accessToken })
    .from(account)
    .where(and(eq(account.providerId, "github"), eq(account.accountId, String(githubUserId))))
    .limit(1);

  const owner = rows[0];

  if (!owner?.accessToken) {
    return { ok: false, status: 403, error: "No DevSpace user is signed in with this GitHub account." };
  }

  const codespace = await runGitHub(port.client(owner.accessToken).getCodespace(codespaceName));

  if (!codespace.ok) {
    const status = codespace.error.status;

    // 404 and 403 both mean this user cannot see that Codespace: never reveal which.
    if (status === 404 || status === 403 || status === 401) {
      return { ok: false, status: 403, error: "The Codespace does not belong to this user." };
    }

    return { ok: false, status: 503, error: "GitHub could not confirm the Codespace; retry shortly." };
  }

  if (codespace.value.displayName !== DEVSPACE_CODESPACE_DISPLAY_NAME) {
    return { ok: false, status: 403, error: "This Codespace was not created by DevSpace." };
  }

  if (!RUNNER_STATES.has(codespace.value.state)) {
    return { ok: false, status: 409, error: `The Codespace is ${codespace.value.state}; a runner cannot connect to it now.` };
  }

  const canPush = await port.canPushTo(token, codespace.value.repoFullName).catch(() => null);

  if (canPush === null) {
    return { ok: false, status: 503, error: "GitHub could not confirm the runner token; retry shortly." };
  }

  if (!canPush) {
    return { ok: false, status: 403, error: "The runner token has no access to this Codespace's repository." };
  }

  return { ok: true, userId: owner.userId, repo: codespace.value.repoFullName, codespaceName: codespace.value.name };
}

/** The `/api/runner/ws` route: authenticate, then hand the upgrade to that (user, repo)'s RepoRunnerDO. */
export async function connectRunner(env: WorkerEnv, request: Request): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade.", { status: 426 });
  }

  if (env.CODESPACES_ENABLED !== "true" || env.DEVSPACE_KILL_SWITCH === "true") {
    return new Response("Codespace mode is disabled.", { status: 503 });
  }

  const auth = await authenticateRunner(env, request);

  if (!auth.ok) {
    logCostEvent({ event: "runner.connect.rejected", origin: "request", terminalReason: `http_${auth.status}` });

    return new Response(auth.error, { status: auth.status });
  }

  // Forward only what the Durable Object needs: the verified identity, never the token.
  const headers = new Headers({ upgrade: "websocket" });
  headers.set(RUNNER_CONNECT_HEADERS.userId, auth.userId);
  headers.set(RUNNER_CONNECT_HEADERS.repo, auth.repo);
  headers.set(RUNNER_CONNECT_HEADERS.codespaceName, auth.codespaceName);

  const stub = env.REPO_RUNNER_DO.getByName(buildRepoRunnerKey(auth.userId, auth.repo));

  return stub.fetch(new Request("https://repo-runner.internal/connect", { headers }));
}
