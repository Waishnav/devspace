import { oauthProvider } from "@better-auth/oauth-provider";
import { type DevSpaceDb, member, organization, schema } from "./db-helpers.ts";
import { betterAuth } from "better-auth";
import { makeSignature } from "better-auth/crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { z } from "zod";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization as organizationPlugin } from "better-auth/plugins";

export interface CreateAuthConfig {
  readonly db: DevSpaceDb;
  readonly baseURL: string;
  readonly secret: string;
  readonly githubClientId: string;
  readonly githubClientSecret: string;
  /** The MCP endpoint URL. MCP clients name it as the OAuth `resource` they want a token for. */
  readonly mcpResource: string;
  readonly loginPage?: string;
  readonly consentPage?: string;
  readonly trustedOrigins?: ReadonlyArray<string>;
}

function slugifyPersonalOrg(name: string, userId: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);

  const suffix = userId.slice(0, 6).toLowerCase();

  return `${base.length > 0 ? base : "personal"}-${suffix}`;
}

export function createAuth(config: CreateAuthConfig) {
  return betterAuth({
    baseURL: config.baseURL,
    secret: config.secret,
    trustedOrigins: config.trustedOrigins ? [...config.trustedOrigins] : undefined,
    database: drizzleAdapter(config.db, {
      provider: "sqlite",
      schema,
    }),
    socialProviders: {
      github: {
        clientId: config.githubClientId,
        clientSecret: config.githubClientSecret,
        // Sign-in is a GitHub App: repository access comes from its installations,
        // and OAuth scopes are ignored, so none are requested beyond the defaults.
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (createdUser) => {
            const now = new Date();
            const orgId = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
            const slug = slugifyPersonalOrg(createdUser.name, createdUser.id);
            await config.db.insert(organization).values({
              id: orgId,
              name: `${createdUser.name}'s Workspace`,
              slug,
              createdAt: now,
              metadata: JSON.stringify({ personal: true }),
            });
            await config.db.insert(member).values({
              id: `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
              organizationId: orgId,
              userId: createdUser.id,
              role: "owner",
              createdAt: now,
            });
          },
        },
      },
    },
    plugins: [
      jwt(),
      organizationPlugin({
        allowUserToCreateOrganization: true,
        creatorRole: "owner",
      }),
      oauthProvider({
        loginPage: config.loginPage ?? "/login",
        consentPage: config.consentPage ?? "/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Without this, an authorize request carrying `resource=<mcp url>` (which
        // spec-following MCP hosts send) is rejected with `invalid_target`.
        resources: [config.mcpResource],
        // Hosts register themselves dynamically; link each new client to the MCP
        // resource so it may ask for a token scoped to it.
        clientRegistrationDefaultResources: [config.mcpResource],
        scopes: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write"],
      }),
    ],
  });
}

export type DevSpaceAuth = ReturnType<typeof createAuth>;

const McpAccessTokenPayload = z.object({
  sub: z.string().min(1),
  scope: z.string().optional(),
});

export interface McpAccessTokenClaims {
  readonly userId: string;
  readonly scopes: ReadonlyArray<string>;
}

/**
 * Verifies an access token this server issued for the MCP resource.
 *
 * Tokens requested with `resource=<mcp url>` are signed JWTs, so they are checked
 * against the server's own signing keys (no network call) for signature, expiry,
 * issuer and audience. Returns null for anything that does not verify.
 *
 * Tradeoff: a JWT stays valid until it expires even if the session behind it is
 * revoked; keep access-token lifetimes short.
 */
export async function verifyMcpAccessToken(
  auth: DevSpaceAuth,
  token: string,
  expected: { readonly issuer: string; readonly audience: string },
): Promise<McpAccessTokenClaims | null> {
  try {
    // SAFETY: the jwt plugin's /jwks endpoint returns a JSON Web Key Set.
    const jwks = (await auth.api.getJwks()) as JSONWebKeySet;

    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: expected.issuer,
      audience: expected.audience,
    });

    const claims = McpAccessTokenPayload.safeParse(payload);

    if (!claims.success) {
      return null;
    }

    return {
      userId: claims.data.sub,
      scopes: (claims.data.scope ?? "").split(" ").filter((scope) => scope.length > 0),
    };
  } catch {
    return null;
  }
}

export interface IssuedSessionCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: "Lax" | "Strict" | "None";
  readonly expires: number | undefined;
}

/**
 * Creates a Better Auth session for an existing user without a sign-in round
 * trip and returns the signed session cookie a browser would hold. Callers must
 * gate this themselves: whoever holds the cookie is that user.
 */
export async function issueSessionCookie(
  auth: DevSpaceAuth,
  input: { readonly userId: string; readonly activeOrganizationId?: string },
): Promise<IssuedSessionCookie> {
  const ctx = await auth.$context;

  const session = await ctx.internalAdapter.createSession(
    input.userId,
    false,
    input.activeOrganizationId ? { activeOrganizationId: input.activeOrganizationId } : undefined,
  );

  const { name, attributes } = ctx.authCookies.sessionToken;
  const sameSite = String(attributes.sameSite ?? "lax").toLowerCase();

  return {
    name,
    value: `${session.token}.${await makeSignature(session.token, ctx.secret)}`,
    path: attributes.path ?? "/",
    httpOnly: attributes.httpOnly ?? true,
    secure: attributes.secure ?? false,
    sameSite: sameSite === "strict" ? "Strict" : sameSite === "none" ? "None" : "Lax",
    expires: attributes.maxAge ? Math.floor(Date.now() / 1000) + attributes.maxAge : undefined,
  };
}
