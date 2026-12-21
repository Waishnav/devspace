import { GitHubApiError } from "@devspace/core";
import { Cause, Effect, Exit } from "effect";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodespacesClient, type CodespacesClient } from "../src/index.ts";

const operations: ReadonlyArray<(client: CodespacesClient) => Effect.Effect<unknown, { readonly message: string }>> = [
  (c) => c.listRepoCodespaces("Waishnav/devspace-test-env"),
  (c) => c.listRepoCodespaces("not a repo"),
  (c) => c.getCodespace("bug-free-memory"),
  (c) => c.startCodespace("bug-free-memory"),
  (c) => c.deleteCodespace("bug-free-memory"),
  (c) => c.setUserCodespaceSecret({ secretName: "S", plaintextValue: "v", selectedRepositoryIds: [1] }),
];

// Visible ASCII, spaces, control characters and non-ASCII, so both the header-safe
// and the rejected paths are drawn. At least 16 characters: GitHub tokens are 40, and a
// shorter string turns up in ordinary prose, so "the message omits it" stops meaning a leak.
const tokenArb = fc.string({
  unit: fc.oneof(fc.constantFrom(..."ghu_abcXYZ019-."), fc.constantFrom("\r", "\n", "\t", " ", "\0"), fc.string({ unit: "grapheme", maxLength: 1 })),
  minLength: 16,
  maxLength: 48,
});

// A hostile HTTP layer: echoes the Authorization header into the failure, like the
// fetch error that triggered this law did. Retry is off, so rate limits and 5xx surface
// directly and must be redacted too.
function stubEchoingFetch(status: () => number): void {
  vi.stubGlobal("fetch", async (_url: string, init?: { readonly headers?: Record<string, string> }) => {
    const authorization = init?.headers?.authorization ?? "";

    return new Response(JSON.stringify({ message: `Bad credentials: ${authorization}` }), {
      status: status(),
      headers: { "content-type": "application/json", "x-accepted-github-permissions": "codespaces=write" },
    });
  });
}

describe("codespaces client errors", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never puts the token in a failure message", async () => {
    let responseStatus = 401;

    stubEchoingFetch(() => responseStatus);

    await fc.assert(
      fc.asyncProperty(
        tokenArb,
        fc.nat({ max: operations.length - 1 }),
        fc.constantFrom(401, 403, 404, 422, 429, 500, 502, 503),
        async (token, index, status) => {
          responseStatus = status;

          const exit = await Effect.runPromiseExit(operations[index]!(createCodespacesClient(token)));
          const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

          if (!(error instanceof GitHubApiError)) {
            throw new Error(`Expected a GitHubApiError, got ${String(error)}`);
          }

          expect(error.message).not.toContain(token);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("rejects a token that is not a header value at once, without a request", async () => {
    let requests = 0;

    vi.stubGlobal("fetch", async () => {
      requests += 1;

      return new Response("{}", { status: 200 });
    });

    const started = Date.now();
    const exit = await Effect.runPromiseExit(createCodespacesClient("ghu_bad\r\ntoken").listRepoCodespaces("a/b"));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("not a valid HTTP header value");
    expect(requests).toBe(0);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
