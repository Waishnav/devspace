import { vi } from "vitest";

type GitHubFakeBody =
  | { readonly total_count: number; readonly installations: ReadonlyArray<{ readonly id: number }> }
  | { readonly total_count: number; readonly repositories: ReadonlyArray<Record<string, string | boolean | { readonly login: string }>> };

/**
 * Replaces api.github.com for code running in this isolate (the Worker under test shares it)
 * with a fake that lists `repos` through one installation, as an app user token (ghu_) sees them.
 * Each response is delayed a random few milliseconds so concurrent requests interleave.
 */
export function stubGitHubRepos(repos: ReadonlyArray<string>, maxDelayMs = 15): () => void {
  const realFetch = globalThis.fetch;
  const delay = () => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * maxDelayMs)));

  const json = (body: GitHubFakeBody) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname !== "api.github.com") {
      return realFetch(input, init);
    }

    await delay();

    if (url.pathname === "/user/installations") {
      return json({ total_count: 1, installations: [{ id: 1 }] });
    }

    if (url.pathname === "/user/installations/1/repositories") {
      return json({
        total_count: repos.length,
        repositories: repos.map((fullName) => {
          const [owner = "", name = ""] = fullName.split("/");

          return { full_name: fullName, name, owner: { login: owner }, private: true, default_branch: "main" };
        }),
      });
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  });

  return () => spy.mockRestore();
}
