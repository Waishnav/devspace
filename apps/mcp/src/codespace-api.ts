import { canEditRepoComputeSettings, parseRepoFullName, type AuthenticatedPrincipal } from "@devspace/core";
import { createDb, repoRunner, workspace } from "@devspace/db";
import { createGitHubGateway } from "@devspace/github";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import type { Context, Hono } from "hono";
import { CALL_WAIT_MS, codespacesEnabled, registerRepoRunnerRow, runnerStubFor, startWithin } from "./codespace-routing.ts";
import type { WorkerEnv } from "./env.ts";
import type { CodespaceOnlyChangesError, WorkspaceRef } from "./repo-runner-rpc.ts";
import { getOrganizationKind, getRepoSettings, repoKey } from "./repo-settings.ts";
import { deleteBootstrapRef, ensureBootstrapRef } from "./runner-bootstrap.ts";
import { logCostEvent } from "./telemetry.ts";
import type { WorkspaceDO } from "./workspace-do.ts";
import type { DestroyWorkspaceRpcResult, RpcErrorResult } from "./workspace-rpc.ts";

type ResolvePrincipal = (request: Request, env: WorkerEnv) => Promise<AuthenticatedPrincipal | null>;

type AppContext = Context<{ Bindings: WorkerEnv }>;

type Authorized =
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal & { readonly githubToken: string }; readonly repo: string; readonly defaultBranch: string }
  | { readonly ok: false; readonly response: Response };

/**
 * The settings route's rules: a repository is reachable only through the caller's GitHub App
 * installations, and changing anything (here: starting, stopping, rebuilding or deleting a
 * Codespace, which spends the user's GitHub quota) takes the role that may change settings.
 */
async function authorize(c: AppContext, resolvePrincipal: ResolvePrincipal, mutation: boolean): Promise<Authorized> {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return { ok: false, response: c.json({ error: "Unauthorized" }, 401) };
  }

  const parsed = parseRepoFullName(`${c.req.param("owner")}/${c.req.param("name")}`);

  if (!parsed) {
    return { ok: false, response: c.json({ error: "Invalid repository." }, 400) };
  }

  if (mutation) {
    const kind = await getOrganizationKind(createDb(c.env.DB), principal.organizationId);

    if (!canEditRepoComputeSettings(principal.role, kind)) {
      return { ok: false, response: c.json({ error: "Only organization owners or admins can manage the repository's Codespace." }, 403) };
    }
  }

  if (!principal.githubToken) {
    return { ok: false, response: c.json({ error: "No GitHub token linked yet." }, 409) };
  }

  const repos = await Effect.runPromiseExit(createGitHubGateway(principal.githubToken).listRepos(100));

  if (repos._tag === "Failure") {
    return { ok: false, response: c.json({ error: "GitHub could not list your repositories; retry shortly." }, 502) };
  }

  const match = repos.value.find((summary) => repoKey(summary.fullName) === repoKey(parsed.fullName));

  if (!match) {
    return { ok: false, response: c.json({ error: "Repository not found in your GitHub App installations." }, 404) };
  }

  return { ok: true, principal: { ...principal, githubToken: principal.githubToken }, repo: match.fullName, defaultBranch: match.defaultBranch };
}

async function mirrorRow(env: WorkerEnv, organizationId: string, userId: string, repo: string) {
  const rows = await createDb(env.DB)
    .select()
    .from(repoRunner)
    .where(and(eq(repoRunner.organizationId, organizationId), eq(repoRunner.userId, userId), eq(repoRunner.repoFullName, repoKey(repo))))
    .limit(1);

  return rows[0] ?? null;
}

/** Every active workspace D1 knows for this user and repository, for a destroy that must not strand one. */
async function knownWorkspaces(env: WorkerEnv, organizationId: string, userId: string, repo: string): Promise<WorkspaceRef[]> {
  const rows = await createDb(env.DB)
    .select({ id: workspace.id })
    .from(workspace)
    .where(
      and(
        eq(workspace.organizationId, organizationId),
        eq(workspace.userId, userId),
        eq(workspace.status, "active"),
        sql`lower(${workspace.repoFullName}) = ${repoKey(repo)}`,
      ),
    )
    .limit(200);

  return rows.map((row) => ({ organizationId, workspaceId: row.id }));
}

const DiscardBody = z.object({ discardCodespaceChanges: z.literal(true) });

async function discardRequested(c: AppContext): Promise<boolean> {
  if (c.req.query("discardCodespaceChanges") === "true") {
    return true;
  }

  const body = await c.req.json().catch(() => null);

  return DiscardBody.safeParse(body).success;
}

/** An RPC refusal as JSON; a refusal over Codespace-only changes names the workspaces it would discard. */
function refusal(c: AppContext, result: RpcErrorResult | CodespaceOnlyChangesError): Response {
  return "codespaceOnlyChanges" in result
    ? c.json({ error: result.error, codespaceOnlyChanges: result.codespaceOnlyChanges }, result.status)
    : c.json({ error: result.error }, result.status);
}

const DISABLED = "Codespaces are turned off on this DevSpace server, so none can be started.";

export function registerCodespaceRoutes(app: Hono<{ Bindings: WorkerEnv }>, resolvePrincipal: ResolvePrincipal): void {
  // Status. Reads D1, and asks GitHub once (never starting anything) so a stop DevSpace did not
  // make shows up; a repository that never had a Codespace touches no Durable Object.
  app.get("/api/repos/:owner/:name/codespace", async (c) => {
    const auth = await authorize(c, resolvePrincipal, false);

    if (!auth.ok) {
      return auth.response;
    }

    const { principal, repo } = auth;
    const settings = await getRepoSettings(createDb(c.env.DB), principal.organizationId, repo);
    const row = await mirrorRow(c.env, principal.organizationId, principal.userId, repo);

    if (!row) {
      return c.json({ repo, settings, codespace: { state: "not_created", codespaceName: null, githubUrl: null, secondsUsedToday: 0, connected: false, workspaces: [] } });
    }

    const live = await runnerStubFor(c.env, principal.userId, repo).observe({ userId: principal.userId, repo, githubToken: principal.githubToken });
    const fresh = (await mirrorRow(c.env, principal.organizationId, principal.userId, repo)) ?? row;

    return c.json({
      repo,
      settings,
      codespace: {
        state: fresh.state,
        codespaceName: fresh.codespaceName,
        githubUrl: fresh.githubUrl,
        machine: fresh.machine,
        lastActiveAt: fresh.lastActiveAt,
        secondsUsedToday: fresh.secondsUsedToday,
        connected: live.ok ? live.connected : false,
        idleStopAt: live.ok ? live.idleStopAt : null,
        workspaces: live.ok ? live.ownedWorkspaces : [],
      },
    });
  });

  app.post("/api/repos/:owner/:name/codespace/start", async (c) => {
    const auth = await authorize(c, resolvePrincipal, true);

    if (!auth.ok) {
      return auth.response;
    }

    const { principal, repo } = auth;
    const settings = await getRepoSettings(createDb(c.env.DB), principal.organizationId, repo);

    if (settings.computeMode !== "codespace") {
      return c.json({ error: "Codespace mode is not enabled for this repository; enable it in the repository settings first." }, 409);
    }

    // Before the bootstrap branch: with Codespaces off, nothing on GitHub may change.
    if (!codespacesEnabled(c.env)) {
      return c.json({ error: DISABLED }, 503);
    }

    await registerRepoRunnerRow(c.env, principal.organizationId, principal.userId, repo, settings.codespaceMachine);
    const runner = runnerStubFor(c.env, principal.userId, repo);

    // A start asked for while GitHub is still stopping it becomes a start once the stop finishes;
    // the bootstrap branch is prepared only if a Codespace has to be created.
    const started = await startWithin(
      runner,
      {
        operationId: `op_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        userId: principal.userId,
        repo,
        githubToken: principal.githubToken,
        ref: auth.defaultBranch,
        machine: settings.codespaceMachine,
        idleMinutes: settings.codespaceIdleMinutes,
        retentionDays: settings.codespaceRetentionDays,
        dailyHoursCap: settings.codespaceDailyHoursCap,
      },
      Date.now() + CALL_WAIT_MS,
      () => ensureBootstrapRef(c.env, principal.githubToken, repo),
    );

    if (!started.ok) {
      return c.json({ error: started.error }, started.status);
    }

    if (started.status === "stopping") {
      // `stillStopping` lets the dashboard show this as a wait, not a failure.
      return c.json(
        { error: "The Codespace is still shutting down from its last stop; GitHub cannot start it until that finishes. Try again in a moment.", stillStopping: true },
        409,
      );
    }

    return c.json(started);
  });

  app.post("/api/repos/:owner/:name/codespace/stop", async (c) => {
    const auth = await authorize(c, resolvePrincipal, true);

    if (!auth.ok) {
      return auth.response;
    }

    const { principal, repo } = auth;

    if (!(await mirrorRow(c.env, principal.organizationId, principal.userId, repo))) {
      return c.json({ ok: true, stopped: false, workspaces: [] });
    }

    const stopped = await runnerStubFor(c.env, principal.userId, repo).stopNow({ userId: principal.userId, repo, githubToken: principal.githubToken });

    return stopped.ok ? c.json(stopped) : c.json({ error: stopped.error }, stopped.status);
  });

  app.post("/api/repos/:owner/:name/codespace/rebuild", async (c) => {
    const auth = await authorize(c, resolvePrincipal, true);

    if (!auth.ok) {
      return auth.response;
    }

    const { principal, repo } = auth;
    const settings = await getRepoSettings(createDb(c.env.DB), principal.organizationId, repo);

    if (settings.computeMode !== "codespace") {
      return c.json({ error: "Codespace mode is not enabled for this repository; enable it in the repository settings first." }, 409);
    }

    // Before the bootstrap branch: with Codespaces off, nothing on GitHub may change.
    if (!codespacesEnabled(c.env)) {
      return c.json({ error: DISABLED }, 503);
    }

    const bootstrap = await ensureBootstrapRef(c.env, principal.githubToken, repo);

    if (!bootstrap.ok) {
      return c.json({ error: bootstrap.error }, 502);
    }

    await registerRepoRunnerRow(c.env, principal.organizationId, principal.userId, repo, settings.codespaceMachine);

    const rebuilt = await runnerStubFor(c.env, principal.userId, repo).rebuild({
      operationId: `op_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      userId: principal.userId,
      repo,
      githubToken: principal.githubToken,
      ref: bootstrap.ref,
      devcontainerPath: bootstrap.devcontainerPath,
      machine: settings.codespaceMachine,
      idleMinutes: settings.codespaceIdleMinutes,
      retentionDays: settings.codespaceRetentionDays,
      dailyHoursCap: settings.codespaceDailyHoursCap,
      force: await discardRequested(c),
      workspaces: await knownWorkspaces(c.env, principal.organizationId, principal.userId, repo),
    });

    return rebuilt.ok ? c.json(rebuilt) : refusal(c, rebuilt);
  });

  app.delete("/api/repos/:owner/:name/codespace", async (c) => {
    const auth = await authorize(c, resolvePrincipal, true);

    if (!auth.ok) {
      return auth.response;
    }

    const { principal, repo } = auth;

    if (!(await mirrorRow(c.env, principal.organizationId, principal.userId, repo))) {
      return c.json({ ok: true, deleted: false, discarded: [] });
    }

    const destroyed = await runnerStubFor(c.env, principal.userId, repo).destroyCodespace({
      userId: principal.userId,
      repo,
      githubToken: principal.githubToken,
      force: await discardRequested(c),
      workspaces: await knownWorkspaces(c.env, principal.organizationId, principal.userId, repo),
    });

    if (!destroyed.ok) {
      return refusal(c, destroyed);
    }

    // The bootstrap branch only exists to create a Codespace from.
    c.executionCtx.waitUntil(deleteBootstrapRef(principal.githubToken, repo));

    return c.json(destroyed);
  });
}

/**
 * Deletes a workspace on both sides: the runner forgets it and removes its worktree (now, or when
 * it reconnects), then WorkspaceDO is wiped with its Codespace-only changes discarded. The caller's
 * organization was already checked by WorkspaceDO (`getRouting`) before the runner is touched.
 */
export async function destroyWorkspaceEverywhere(
  env: WorkerEnv,
  stub: DurableObjectStub<WorkspaceDO>,
  organizationId: string,
  workspaceId: string,
): Promise<DestroyWorkspaceRpcResult> {
  const routing = await stub.getRouting(organizationId);

  if (!routing.ok) {
    return routing.status === 404 ? stub.destroy(organizationId) : routing;
  }

  const { metadata, ownership } = routing;

  // A runner exists only for a (user, repository) that registered one; never create one here.
  const hasRunner =
    ownership.owner !== "edge" ||
    (
      await createDb(env.DB)
        .select({ id: repoRunner.id })
        .from(repoRunner)
        .where(and(eq(repoRunner.userId, metadata.userId), eq(repoRunner.repoFullName, repoKey(metadata.repo))))
        .limit(1)
        .catch(() => [{ id: "unknown" }])
    ).length > 0;

  if (hasRunner) {
    const dropped = await runnerStubFor(env, metadata.userId, metadata.repo).dropWorkspace({ organizationId, workspaceId });

    if (!dropped.ok) {
      logCostEvent({ event: "workspace.destroy.drop_failed", organizationId, objectId: workspaceId, origin: "request", terminalReason: `http_${dropped.status}` });

      // The Codespace still holds it: deleting only the edge copy would orphan the worktree.
      if (ownership.owner !== "edge") {
        return dropped;
      }
    }
  }

  return stub.destroy(organizationId, { discardCodespaceChanges: true });
}
