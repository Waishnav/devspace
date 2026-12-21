import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { createDb, member, organization, user } from "@devspace/db";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { stubGitHubRepos } from "./github-stub.ts";

const AUTH = { authorization: "Bearer dev-test-token-123" };
const REPOS = Array.from({ length: 8 }, (_, i) => `acme/repo-${i}`);

let restoreFetch: (() => void) | undefined;

afterEach(() => restoreFetch?.());

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const db = createDb(env.DB);
  const now = new Date();

  await db.insert(user).values({ id: "user_local_dev", name: "dev", email: "dev@example.test", createdAt: now, updatedAt: now });
  await db.insert(organization).values({ id: "org_local_dev", name: "dev", slug: "dev", createdAt: now });
  await db.insert(member).values({ id: "mem_dev", organizationId: "org_local_dev", userId: "user_local_dev", role: "owner", createdAt: now });
});

interface RouteBody {
  readonly repos?: ReadonlyArray<{ readonly fullName: string }>;
  readonly fullName?: string;
  readonly settings?: { readonly codespaceIdleMinutes: number };
}

type Call =
  | { readonly kind: "patch"; readonly repo: number; readonly idleMinutes: number }
  | { readonly kind: "list" };

/** A request that never settles is cancelled by workerd; give up well before the test times out. */
async function withDeadline(response: Promise<Response>, ms = 4000): Promise<Response | "hung"> {
  return Promise.race([response, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms))]);
}

describe("concurrent requests that call GitHub", () => {
  it("each completes with its own correct response and none hangs", async () => {
    restoreFetch = stubGitHubRepos(REPOS);

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("patch" as const),
              repo: fc.integer({ min: 0, max: REPOS.length - 1 }),
              idleMinutes: fc.integer({ min: 1, max: 60 }),
            }),
            fc.constant({ kind: "list" as const }),
          ),
          { minLength: 2, maxLength: 6 },
        ),
        async (calls: ReadonlyArray<Call>) => {
          const responses = await Promise.all(
            calls.map((call) =>
              withDeadline(
                call.kind === "list"
                  ? exports.default.fetch("http://mcp.test/api/repos", { headers: AUTH })
                  : exports.default.fetch(`http://mcp.test/api/repos/${REPOS[call.repo]}/settings`, {
                      method: "PATCH",
                      headers: { ...AUTH, "content-type": "application/json" },
                      body: JSON.stringify({ codespaceIdleMinutes: call.idleMinutes }),
                    }),
              ),
            ),
          );

          for (const [i, call] of calls.entries()) {
            const response = responses[i];
            expect(response, `request ${i} (${call.kind}) hung`).not.toBe("hung");

            if (response === "hung" || response === undefined) {
              continue;
            }

            expect(response.status, `request ${i} (${call.kind})`).toBe(200);
            const body = await response.json<RouteBody>();

            if (call.kind === "list") {
              expect((body.repos ?? []).map((repo) => repo.fullName).sort()).toEqual([...REPOS].sort());
            } else {
              // Concurrent PATCHes to one repo race on the row; the response names that repo either way.
              expect(body.fullName).toBe(REPOS[call.repo]);
              const sameRepo = calls.filter((c) => c.kind === "patch" && c.repo === call.repo);

              if (sameRepo.length === 1) {
                expect(body.settings).toMatchObject({ codespaceIdleMinutes: call.idleMinutes });
              }
            }
          }
        },
      ),
      { numRuns: 15 },
    );
  }, 120_000);
});
