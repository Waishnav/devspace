import { createAuth } from "@devspace/auth";
import type { AuthenticatedPrincipal, OrgRole } from "@devspace/core";
import {
  account,
  createDb,
  githubInstallation,
  member,
  oauthAccessToken,
  verifyRun,
  workspace,
} from "@devspace/db";
import { createGitHubGateway, verifyGitHubWebhookSignature } from "@devspace/github";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { and, desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { WorkerEnv } from "./env.ts";
import { createDevSpaceMcpServer } from "./mcp-server.ts";

export { WorkspaceDO } from "./workspace-do.ts";

interface GitHubWebhookPayload {
  readonly action?: string;
  readonly installation?: {
    readonly id?: number;
    readonly account?: {
      readonly login?: string;
      readonly type?: string;
    };
  };
  readonly workflow_run?: {
    readonly id?: number;
    readonly status?: string;
    readonly conclusion?: string | null;
    readonly html_url?: string;
    readonly head_branch?: string;
    readonly head_sha?: string;
  };
}

function buildAuth(env: WorkerEnv) {
  const db = createDb(env.DB);

  return createAuth({
    db,
    baseURL: env.MCP_PUBLIC_URL,
    secret: env.BETTER_AUTH_SECRET,
    githubClientId: env.GITHUB_CLIENT_ID,
    githubClientSecret: env.GITHUB_CLIENT_SECRET,
    loginPage: `${env.APP_URL}/login`,
    consentPage: `${env.APP_URL}/consent`,
    trustedOrigins: [env.APP_URL, env.MCP_PUBLIC_URL],
  });
}

function parseOrgRole(role: string | undefined): OrgRole {
  if (role === "owner" || role === "admin") {
    return role;
  }

  return "member";
}

async function resolvePrincipal(request: Request, env: WorkerEnv): Promise<AuthenticatedPrincipal | null> {
  const authHeader = request.headers.get("authorization") ?? "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (env.DEVSPACE_DEV_TOKEN && bearerToken.length > 0 && bearerToken === env.DEVSPACE_DEV_TOKEN) {
    return {
      userId: "user_local_dev",
      organizationId: "org_local_dev",
      role: "owner",
      githubLogin: "local-dev",
      githubToken: env.GITHUB_TOKEN,
    };
  }

  const db = createDb(env.DB);

  if (bearerToken.length > 0) {
    try {
      const tokenRows = await db
        .select()
        .from(oauthAccessToken)
        .where(eq(oauthAccessToken.token, bearerToken))
        .limit(1);

      const tokenRecord = tokenRows[0];

      if (tokenRecord?.userId) {
        const userId = tokenRecord.userId;
        const memberRows = await db.select().from(member).where(eq(member.userId, userId)).limit(1);

        const ghRows = await db
          .select()
          .from(account)
          .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
          .limit(1);

        return {
          userId,
          organizationId: memberRows[0]?.organizationId ?? "org_personal",
          role: parseOrgRole(memberRows[0]?.role),
          githubLogin: ghRows[0]?.accountId ?? userId,
          githubToken: ghRows[0]?.accessToken ?? env.GITHUB_TOKEN,
        };
      }
    } catch {
      return null;
    }
  }

  const auth = buildAuth(env);

  try {
    const session = await auth.api.getSession({ headers: request.headers });

    if (session?.user) {
      const userId = session.user.id;
      const memberRows = await db.select().from(member).where(eq(member.userId, userId)).limit(1);

      const ghRows = await db
        .select()
        .from(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
        .limit(1);

      return {
        userId,
        organizationId: session.session.activeOrganizationId ?? memberRows[0]?.organizationId ?? "org_personal",
        role: parseOrgRole(memberRows[0]?.role),
        githubLogin: session.user.name,
        githubToken: ghRows[0]?.accessToken ?? env.GITHUB_TOKEN,
      };
    }
  } catch {
    return null;
  }

  return null;
}

const app = new Hono<{ Bindings: WorkerEnv }>();

app.use(
  "*",
  cors({
    origin: (origin) => origin || "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "Mcp-Session-Id", "MCP-Protocol-Version"],
    exposeHeaders: ["Mcp-Session-Id"],
    credentials: true,
  }),
);

app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "devspace-mcp",
    version: "2.0.0",
    mode: "edge-vfs",
  }),
);

app.get("/.well-known/oauth-protected-resource", (c) => {
  const baseUrl = c.env.MCP_PUBLIC_URL.replace(/\/$/, "");

  return c.json({
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    scopes_supported: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write"],
    bearer_methods_supported: ["header"],
  });
});

app.get("/.well-known/oauth-authorization-server", (c) => {
  const baseUrl = c.env.MCP_PUBLIC_URL.replace(/\/$/, "");

  return c.json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/api/auth/oauth2/authorize`,
    token_endpoint: `${baseUrl}/api/auth/oauth2/token`,
    registration_endpoint: `${baseUrl}/api/auth/oauth2/register`,
    jwks_uri: `${baseUrl}/api/auth/jwks`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write"],
  });
});

app.all("/api/auth/*", async (c) => {
  const auth = buildAuth(c.env);

  return auth.handler(c.req.raw);
});

app.all("/mcp", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    const resourceMetadataUrl = `${c.env.MCP_PUBLIC_URL.replace(/\/$/, "")}/.well-known/oauth-protected-resource`;

    return c.json(
      { error: "Unauthorized. Connect via OAuth 2.1 or pass DEVSPACE_DEV_TOKEN." },
      401,
      {
        "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
      },
    );
  }

  const server = createDevSpaceMcpServer(c.env, principal);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);

  return transport.handleRequest(c.req.raw);
});

app.get("/api/repos", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  if (!principal.githubToken) {
    return c.json({ repos: [], warning: "No GitHub token linked yet." });
  }

  const gateway = createGitHubGateway(principal.githubToken);
  const exit = await Effect.runPromiseExit(gateway.listRepos(30));

  if (exit._tag === "Failure") {
    return c.json({ error: String(exit.cause) }, 502);
  }

  return c.json({ repos: exit.value });
});

app.get("/api/github/installations", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const installUrl = c.env.GITHUB_APP_SLUG
    ? `https://github.com/apps/${c.env.GITHUB_APP_SLUG}/installations/new?state=${encodeURIComponent(principal.organizationId)}`
    : null;

  const db = createDb(c.env.DB);

  try {
    const rows = await db
      .select()
      .from(githubInstallation)
      .where(eq(githubInstallation.organizationId, principal.organizationId));

    return c.json({ installations: rows, installUrl });
  } catch {
    return c.json({ installations: [], installUrl });
  }
});

app.get("/api/github/install-callback", async (c) => {
  const installationIdRaw = c.req.query("installation_id") ?? "";
  const orgIdParam = c.req.query("state") ?? "";
  const installationId = Number(installationIdRaw);
  const principal = await resolvePrincipal(c.req.raw, c.env);
  const targetOrgId = orgIdParam.length > 0 ? orgIdParam : (principal?.organizationId ?? "");

  if (Number.isInteger(installationId) && installationId > 0 && targetOrgId.length > 0) {
    const db = createDb(c.env.DB);
    const now = new Date();

    try {
      await db
        .insert(githubInstallation)
        .values({
          id: `ghi_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          organizationId: targetOrgId,
          installationId,
          accountLogin: principal?.githubLogin ?? "github-org",
          accountType: "Organization",
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: githubInstallation.installationId,
          set: { organizationId: targetOrgId, updatedAt: now },
        });
    } catch {
      // Ignore if D1 isn't migrated yet.
    }
  }

  return c.redirect(`${c.env.APP_URL.replace(/\/$/, "")}/?github_installed=1`);
});

app.get("/api/workspaces", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const db = createDb(c.env.DB);

  try {
    const rows = await db
      .select()
      .from(workspace)
      .where(eq(workspace.organizationId, principal.organizationId))
      .orderBy(desc(workspace.updatedAt))
      .limit(50);

    return c.json({ workspaces: rows });
  } catch {
    return c.json({ workspaces: [] });
  }
});

app.get("/api/workspaces/:id/diff", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const workspaceId = c.req.param("id");
  const stub = c.env.WORKSPACE_DO.get(c.env.WORKSPACE_DO.idFromName(workspaceId));

  const response = await stub.fetch("https://workspace.internal/diff", {
    method: "GET",
    headers: { "X-DevSpace-Org-Id": principal.organizationId },
  });

  const text = await response.text();

  return new Response(text, {
    status: response.status,
    headers: { "Content-Type": "application/json" },
  });
});

app.get("/api/workspaces/:id/status", async (c) => {
  const principal = await resolvePrincipal(c.req.raw, c.env);

  if (!principal) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const workspaceId = c.req.param("id");
  const stub = c.env.WORKSPACE_DO.get(c.env.WORKSPACE_DO.idFromName(workspaceId));

  const response = await stub.fetch("https://workspace.internal/status", {
    method: "GET",
    headers: { "X-DevSpace-Org-Id": principal.organizationId },
  });

  const text = await response.text();

  return new Response(text, {
    status: response.status,
    headers: { "Content-Type": "application/json" },
  });
});

app.post("/webhooks/github", async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header("x-hub-signature-256") ?? "";

  if (c.env.GITHUB_WEBHOOK_SECRET && c.env.GITHUB_WEBHOOK_SECRET.length > 0) {
    const valid = await verifyGitHubWebhookSignature(c.env.GITHUB_WEBHOOK_SECRET, rawBody, signature);

    if (!valid) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }
  }

  const event = c.req.header("x-github-event") ?? "";
  // SAFETY: GitHub webhook body matches GitHubWebhookPayload subset.
  const payload = JSON.parse(rawBody) as GitHubWebhookPayload;

  if (event === "workflow_run" && payload.workflow_run?.id) {
    const run = payload.workflow_run;

    const status =
      run.status === "completed"
        ? run.conclusion === "success"
          ? "passed"
          : run.conclusion === "cancelled"
            ? "cancelled"
            : "failed"
        : run.status ?? "in_progress";

    const db = createDb(c.env.DB);

    try {
      await db
        .update(verifyRun)
        .set({
          status,
          htmlUrl: run.html_url ?? null,
          updatedAt: new Date(),
        })
        .where(eq(verifyRun.githubRunId, String(run.id)));
    } catch {
      // Ignore if run wasn't tracked in D1.
    }
  }

  if (event === "installation" && payload.action === "deleted" && payload.installation?.id) {
    const db = createDb(c.env.DB);

    try {
      await db
        .delete(githubInstallation)
        .where(eq(githubInstallation.installationId, payload.installation.id));
    } catch {
      // Ignore if installation wasn't stored.
    }
  }

  return c.json({ received: true, event });
});

export default app;
