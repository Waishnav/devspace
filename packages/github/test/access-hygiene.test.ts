import { Effect } from "effect";
import type { Octokit } from "octokit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubGateway, runGhRpcCommand, unsupportedGhForm } from "../src/index.ts";

describe("unsupported gh forms", () => {
  // Any API access throws: a refused form must answer before reaching GitHub.
  // SAFETY: deliberately empty stand-in for the Octokit client.
  const offline = {} as Octokit;
  const request = { repo: "wyomlabs/devspace", branch: "devspace/ws_1", baseRef: "main" };

  it("fail with one line naming the working alternative", async () => {
    const refused: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["pr", "view", "12", "--json", "title,body"], "gh api repos/wyomlabs/devspace/pulls/<number> | jq"],
      [["pr", "list", "--json=number", "--jq", ".[].number"], "gh api"],
      [["run", "list", "-q", ".[0]"], "gh api"],
      [["issue", "view", "3", "--template", "{{.title}}"], "gh api"],
      [["pr", "view", "12", "--web"], "drop --web"],
      [["api", "repos/wyomlabs/devspace/pulls", "--jq", ".[].title"], "| jq"],
      [["api", "repos/wyomlabs/devspace/issues", "-f", "state=closed"], "?state=closed"],
      [["api", "repos/wyomlabs/devspace/pulls", "--paginate"], "page=<n>"],
      [["api", "repos/wyomlabs/devspace/contents/a.ts", "-H", "Accept: application/vnd.github.raw"], "base64 -d"],
    ];

    for (const [args, alternative] of refused) {
      const result = await runGhRpcCommand(offline, { ...request, args: [...args] });

      expect({ args, exitCode: result.exitCode, stdout: result.stdout }).toEqual({ args, exitCode: 1, stdout: "" });
      expect(result.stderr, args.join(" ")).toContain(alternative);
      expect(result.stderr.trim().split("\n"), args.join(" ")).toHaveLength(1);
    }
  });

  it("leave supported forms alone, including flag-like text inside flag values", () => {
    const supported: ReadonlyArray<ReadonlyArray<string>> = [
      ["pr", "view", "12"],
      ["pr", "create", "--title", "Fix", "--body", "--json is not a flag here"],
      ["pr", "list", "--state", "all", "-L", "5"],
      ["run", "view", "99", "--log-failed"],
      ["api", "repos/wyomlabs/devspace/pulls?state=closed"],
      ["workflow", "run", "verify.yml", "--ref", "main"],
    ];

    for (const args of supported) {
      expect(unsupportedGhForm(args, request.repo), args.join(" ")).toBeUndefined();
    }
  });
});

interface FakeInstallation {
  readonly id: number;
  readonly login: string;
  readonly selection: "all" | "selected";
  readonly repos: ReadonlyArray<string>;
}

function mulberry32(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The GitHub endpoints an app user token uses to see its installations, with Link pagination. */
function fakeGitHub(installations: ReadonlyArray<FakeInstallation>): typeof fetch {
  return async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    const json = (body: string, headers: Record<string, string> = {}) => {
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "application/json", ...headers },
      });

      // A real fetch response carries its URL; Octokit's paginator reads it.
      Object.defineProperty(response, "url", { value: url.toString() });

      return response;
    };

    if (url.pathname === "/user/installations") {
      return json(
        JSON.stringify({
          total_count: installations.length,
          installations: installations.map((installation) => ({
            id: installation.id,
            account: { login: installation.login, type: "User" },
            repository_selection: installation.selection,
          })),
        }),
      );
    }

    const match = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    const installation = installations.find((candidate) => String(candidate.id) === match?.[1]);

    if (installation) {
      const perPage = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      const slice = installation.repos.slice((page - 1) * perPage, page * perPage);
      const hasNext = page * perPage < installation.repos.length;
      const next = new URL(url);
      next.searchParams.set("page", String(page + 1));

      return json(
        JSON.stringify({ total_count: installation.repos.length, repositories: slice.map((full_name) => ({ full_name })) }),
        hasNext ? { link: `<${next.toString()}>; rel="next"` } : {},
      );
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
}

describe("isAppInstalledOn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("agrees with the installation model for app user tokens, across pagination and letter case", async () => {
    const owners = ["alice", "Wyomlabs", "acme-co"];

    for (let seed = 1; seed <= 8; seed += 1) {
      const rand = mulberry32(seed);

      const installations: FakeInstallation[] = owners.flatMap((login, index) =>
        rand() < 0.7
          ? [
              {
                id: 100 + index,
                login,
                selection: rand() < 0.3 ? "all" : "selected",
                // Up to 230 repos so the 100-per-page listing spans several pages.
                repos: Array.from({ length: Math.floor(rand() * 230) }, (_, at) => `${login}/repo-${at}`),
              },
            ]
          : [],
      );

      vi.stubGlobal("fetch", fakeGitHub(installations));

      const gateway = createGitHubGateway("ghu_test");

      for (let probe = 0; probe < 12; probe += 1) {
        const owner = owners[Math.floor(rand() * owners.length)] ?? "alice";
        const name = `repo-${Math.floor(rand() * 260)}`;
        const query = rand() < 0.5 ? `${owner}/${name}` : `${owner}/${name}`.toUpperCase();

        const expected = installations.some(
          (installation) =>
            installation.login.toLowerCase() === owner.toLowerCase() &&
            (installation.selection === "all" || installation.repos.includes(`${owner}/${name}`)),
        );

        expect({ seed, query, installed: await Effect.runPromise(gateway.isAppInstalledOn(query)) }).toEqual({
          seed,
          query,
          installed: expected,
        });
      }
    }
    // Octokit's request pipeline is slow per call even against a local fake.
  }, 30_000);

  it("keeps today's behaviour for tokens that are not app user tokens, even with the API unreachable", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("network down");
    });

    for (const token of ["gho_classic", "ghp_personal", "github_pat_fine"]) {
      expect(await Effect.runPromise(createGitHubGateway(token).isAppInstalledOn("someone/public-repo"))).toBe(true);
    }
  });
});
