/**
 * `pnpm qa:api -- <METHOD> <path> [json-body]`: calls this worktree's Worker REST API as the
 * `owner` persona (a session from the local QA bootstrap), the way the dashboard does, and
 * prints the status and redacted JSON. For example:
 *
 *   pnpm qa:api -- PATCH /api/repos/Waishnav/devspace-test-env/settings '{"computeMode":"codespace"}'
 *   pnpm qa:api -- GET /api/repos/Waishnav/devspace-test-env/codespace
 */
import { bootstrapOwner, fixtureWarning, loadQaConfig, parseCli, redact, runMain } from "./lib.ts";

const METHODS = new Set(["GET", "POST", "PATCH", "PUT", "DELETE"]);

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2), []);
  const [method = "", path = "", body] = cli.positional;

  if (!METHODS.has(method.toUpperCase()) || !path.startsWith("/api/")) {
    throw new Error("Usage: pnpm qa:api -- <GET|POST|PATCH|PUT|DELETE> </api/...> [json-body]");
  }

  const config = loadQaConfig({ mcpUrl: cli.flags.get("--mcp-url")?.[0], appUrl: cli.flags.get("--app-url")?.[0] });
  const bootstrap = await bootstrapOwner(config);
  const warning = fixtureWarning(bootstrap);

  if (warning) console.error(warning);

  const secrets = [config.secret, ...bootstrap.cookies.map((cookie) => cookie.value)];

  const headers = new Headers({
    cookie: bootstrap.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    // The dashboard's origin: credentialed CORS and Better Auth's origin check expect it.
    origin: config.appUrl,
  });

  if (body !== undefined) headers.set("content-type", "application/json");

  const response = await fetch(new URL(path, config.mcpUrl), { method: method.toUpperCase(), headers, body: body ?? null });

  const text = await response.text();
  console.log(`${response.status} ${method.toUpperCase()} ${path}`);
  console.log(redact(text, secrets));

  if (!response.ok) process.exitCode = 1;
}

await runMain(main);
