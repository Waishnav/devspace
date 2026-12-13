import { oauthProvider } from "@better-auth/oauth-provider";
import { type DevSpaceDb, member, organization, schema } from "./db-helpers.ts";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization as organizationPlugin } from "better-auth/plugins";

export interface CreateAuthConfig {
  readonly db: DevSpaceDb;
  readonly baseURL: string;
  readonly secret: string;
  readonly githubClientId: string;
  readonly githubClientSecret: string;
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
        scope: ["read:user", "user:email", "repo", "workflow"],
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
        scopes: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write"],
      }),
    ],
  });
}

export type DevSpaceAuth = ReturnType<typeof createAuth>;
