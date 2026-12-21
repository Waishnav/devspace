/**
 * Local QA bootstrap: signs a QA script in as an existing user of the local D1
 * so `qa:browser` and `qa:mcp` exercise the real app without a GitHub OAuth
 * round trip. Only reachable from builds where `__DEVSPACE_QA_BOOTSTRAP__` is
 * true (never production), and only for local requests carrying the worktree's
 * QA secret. See .agents/skills/devspace-qa.
 */
import { type DevSpaceAuth, issueSessionCookie } from "@devspace/auth";
import { account, createDb, member } from "@devspace/db";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import { constantTimeSecretEquals } from "./secrets.ts";

export const QA_BOOTSTRAP_PATH = "/api/dev/qa/bootstrap";
export const QA_SECRET_HEADER = "x-devspace-qa-secret";
export const QA_SECRET_MIN_LENGTH = 32;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// What local workerd may report as the visitor's address.
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export type QaBootstrapRefusal =
  | "missing-secret"
  | "wrong-secret"
  | "non-local-server"
  | "non-local-host"
  | "through-cloudflare";

function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * Why a bootstrap request is refused, or null when it is accepted.
 *
 * Traffic that came through Cloudflare (for example the user's tunnel to the
 * primary checkout) carries `cf-ray` and the visitor's public address, and
 * reaches the Worker under the tunnel's hostname. Any of those refuses it.
 */
export async function getQaBootstrapRefusal(
  request: Request,
  env: Pick<WorkerEnv, "DEVSPACE_QA_BOOTSTRAP_SECRET" | "BETTER_AUTH_SECRET" | "MCP_PUBLIC_URL">,
): Promise<QaBootstrapRefusal | null> {
  const secret = env.DEVSPACE_QA_BOOTSTRAP_SECRET;

  // Reusing the auth signing secret would let anyone who holds it mint sessions here too.
  if (!secret || secret.length < QA_SECRET_MIN_LENGTH || secret === env.BETTER_AUTH_SECRET) {
    return "missing-secret";
  }

  const provided = request.headers.get(QA_SECRET_HEADER) ?? "";

  if (provided.length === 0 || !(await constantTimeSecretEquals(provided, secret))) {
    return "wrong-secret";
  }

  if (!isLoopbackUrl(env.MCP_PUBLIC_URL)) {
    return "non-local-server";
  }

  if (!isLoopbackUrl(request.url)) {
    return "non-local-host";
  }

  const connectingIp = request.headers.get("cf-connecting-ip");

  if (request.headers.has("cf-ray") || (connectingIp !== null && !LOOPBACK_ADDRESSES.has(connectingIp))) {
    return "through-cloudflare";
  }

  return null;
}

/** What to fix, told only to a caller that proved it holds the secret. */
const REFUSAL_MESSAGES: Record<Exclude<QaBootstrapRefusal, "missing-secret" | "wrong-secret">, string> = {
  "non-local-server":
    "This Worker's MCP_PUBLIC_URL is not a loopback origin. QA bootstrap only runs on a worktree server seeded by `pnpm dev:seed`.",
  "non-local-host":
    "QA bootstrap only accepts localhost, 127.0.0.1 or ::1. Call the worktree server's own origin, not a tunnel.",
  "through-cloudflare":
    "This request came through Cloudflare (cf-ray or a public cf-connecting-ip). Call the worktree server directly, not through a tunnel.",
};

const BootstrapInput = z.object({
  persona: z.literal("owner"),
});

export type FixtureAccess = "installed" | "not_installed" | "no_token" | "token_rejected" | "unknown";

async function checkFixtureAccess(repository: string, githubToken: string | null): Promise<FixtureAccess> {
  if (!githubToken) {
    return "no_token";
  }

  try {
    const response = await fetch(`https://api.github.com/repos/${repository}`, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "DevSpace-v2-qa",
      },
    });

    if (response.ok) {
      return "installed";
    }

    // A GitHub App user token only sees repositories the app is installed on.
    if (response.status === 404) {
      return "not_installed";
    }

    if (response.status === 401) {
      return "token_rejected";
    }

    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function handleQaBootstrap(request: Request, env: WorkerEnv, auth: DevSpaceAuth): Promise<Response> {
  const refusal = await getQaBootstrapRefusal(request, env);

  if (refusal === "missing-secret" || refusal === "wrong-secret") {
    // Indistinguishable from a route that does not exist.
    return new Response("404 Not Found", { status: 404 });
  }

  if (refusal) {
    return Response.json({ error: REFUSAL_MESSAGES[refusal] }, { status: 403 });
  }

  const input = BootstrapInput.safeParse(await request.json().catch(() => null));

  if (!input.success) {
    return Response.json({ error: 'Body must be {"persona":"owner"}.' }, { status: 400 });
  }

  const db = createDb(env.DB);

  // The owner persona is the GitHub-linked user already in the seeded D1, so
  // GitHub calls use that user's real app user token.
  const owners = await db
    .select({ userId: account.userId, githubId: account.accountId, accessToken: account.accessToken })
    .from(account)
    .where(and(eq(account.providerId, "github"), isNotNull(account.accessToken)))
    .orderBy(asc(account.createdAt));

  const owner = owners[0];

  if (!owner) {
    return Response.json(
      {
        error:
          "No GitHub-linked user in this worktree's local D1. Sign in once with GitHub in the primary checkout, then run `pnpm dev:seed --reset`.",
      },
      { status: 409 },
    );
  }

  const memberships = await db
    .select({ organizationId: member.organizationId, role: member.role })
    .from(member)
    .where(eq(member.userId, owner.userId))
    .orderBy(asc(member.createdAt));

  const ownedOrg = memberships.find((row) => row.role === "owner") ?? memberships[0];

  const cookie = await issueSessionCookie(auth, {
    userId: owner.userId,
    activeOrganizationId: ownedOrg?.organizationId,
  });

  const fixtureRepository = env.DEVSPACE_QA_REPOSITORY ?? null;
  const fixtureAccess = fixtureRepository ? await checkFixtureAccess(fixtureRepository, owner.accessToken) : null;

  return Response.json({
    persona: input.data.persona,
    cookies: [cookie],
    user: {
      id: owner.userId,
      githubId: owner.githubId,
      organizationId: ownedOrg?.organizationId ?? null,
      role: ownedOrg?.role ?? null,
    },
    fixture: fixtureRepository
      ? {
          repository: fixtureRepository,
          access: fixtureAccess,
          installUrl: env.GITHUB_APP_SLUG ? `https://github.com/apps/${env.GITHUB_APP_SLUG}/installations/new` : null,
        }
      : null,
  });
}

/** Middleware form: answers the bootstrap path, passes every other request on. */
export async function qaBootstrapRoute(
  request: Request,
  env: WorkerEnv,
  auth: () => DevSpaceAuth,
  next: () => Promise<void>,
): Promise<Response | void> {
  if (request.method !== "POST" || new URL(request.url).pathname !== QA_BOOTSTRAP_PATH) {
    return next();
  }

  return handleQaBootstrap(request, env, auth());
}
