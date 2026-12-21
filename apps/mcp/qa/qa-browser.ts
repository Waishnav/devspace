/**
 * `pnpm qa:browser -- --app-url <origin> --persona owner|anonymous [--json]`:
 * opens a fresh agent-browser session on this worktree's web app, signed in
 * through the Worker's QA bootstrap (owner) or signed out (anonymous), and
 * prints the session name to drive. Cookies and secrets are never printed.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  RUN_ID_PATTERN,
  bootstrapOwner,
  fixtureWarning,
  loadQaConfig,
  parseCli,
  redact,
  runMain,
} from "./lib.ts";

const USAGE = `Usage: pnpm qa:browser -- --app-url <local origin> [options]

Options:
  --app-url <url>     This worktree's web origin, as \`pnpm qa:dev\` printed it (required)
  --mcp-url <url>     This worktree's MCP origin (default: from apps/mcp/.dev.vars)
  --persona <name>    owner | anonymous (default: owner)
  --run-id <id>       Label for the browser session (default: random)
  --json              Print a machine-readable summary
`;

let knownSecrets: string[] = [];

function agentBrowser(args: ReadonlyArray<string>): string {
  const result = spawnSync("agent-browser", args, { encoding: "utf8" });

  if (result.error) throw result.error;

  if (result.status !== 0) {
    const detail = redact((result.stderr || result.stdout || "").trim(), knownSecrets);
    // Never echo the arguments: a cookie value may be among them.
    throw new Error(`agent-browser ${args.slice(2, 4).join(" ")} failed (exit ${result.status})${detail ? `: ${detail}` : ""}`);
  }

  return result.stdout.trim();
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }

  return check();
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2), ["--json", "--help"]);

  if (cli.switches.has("--help")) {
    console.log(USAGE);

    return;
  }

  const persona = cli.flags.get("--persona")?.[0] ?? "owner";

  if (persona !== "owner" && persona !== "anonymous") throw new Error("--persona must be owner or anonymous.");
  const appUrlFlag = cli.flags.get("--app-url")?.[0];

  if (!appUrlFlag) throw new Error(`Pass --app-url.\n\n${USAGE}`);
  const runId = cli.flags.get("--run-id")?.[0] ?? randomUUID().slice(0, 8);

  if (!RUN_ID_PATTERN.test(runId)) throw new Error("--run-id must be 1-40 letters, digits or hyphens.");
  const json = cli.switches.has("--json");

  const config = loadQaConfig({ appUrl: appUrlFlag, mcpUrl: cli.flags.get("--mcp-url")?.[0] });
  knownSecrets = [config.secret];

  const bootstrap = persona === "owner" ? await bootstrapOwner(config) : null;
  knownSecrets.push(...(bootstrap?.cookies.map((cookie) => cookie.value) ?? []));

  // A new, worktree-scoped session per run never disturbs another agent's browser.
  const session = agentBrowser(["session", "id", "--scope", "worktree", "--prefix", `devspace-qa-${persona}-${runId}`]);
  agentBrowser(["--session", session, "open", "about:blank"]);

  // The Worker sets the session cookie on its own origin; the app reads it with
  // credentialed requests to that origin. Cookies ignore ports, so one host cookie serves both.
  for (const cookie of bootstrap?.cookies ?? []) {
    const args = ["--session", session, "cookies", "set", cookie.name, cookie.value, "--url", config.mcpUrl, "--path", cookie.path];

    if (cookie.httpOnly) args.push("--httpOnly");

    if (cookie.secure) args.push("--secure");
    args.push("--sameSite", cookie.sameSite);

    if (cookie.expires !== undefined) args.push("--expires", String(cookie.expires));
    agentBrowser(args);
  }

  agentBrowser(["--session", session, "open", `${config.appUrl}/`]);

  const currentPath = () => {
    const url = new URL(agentBrowser(["--session", session, "get", "url"]));

    if (url.origin !== config.appUrl) throw new Error(`The browser left this worktree's origin: ${url.origin}`);

    return url.pathname;
  };

  const sessionCheck = `fetch(${JSON.stringify(`${config.mcpUrl}/api/auth/get-session`)}, { credentials: "include" }).then((r) => r.json()).then((s) => Boolean(s && s.user && s.user.id === ${JSON.stringify(bootstrap?.user.id ?? null)}))`;
  const signedIn = agentBrowser(["--session", session, "eval", sessionCheck]) === "true";

  if (bootstrap) {
    if (!signedIn) throw new Error("The browser session is not signed in as the owner after the bootstrap.");
    // The app redirects to /login client-side when it sees no session; give it time to decide.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1500));

    if (currentPath() === "/login") throw new Error("The app redirected the owner to /login.");
  } else {
    if (!(await waitFor(() => currentPath() === "/login", 15_000))) {
      throw new Error("The anonymous browser did not land on /login.");
    }
  }

  const warning = bootstrap ? fixtureWarning(bootstrap) : null;

  const summary = {
    session,
    runId,
    persona,
    appUrl: config.appUrl,
    mcpUrl: config.mcpUrl,
    url: `${config.appUrl}${currentPath()}`,
    user: bootstrap ? { id: bootstrap.user.id, githubId: bootstrap.user.githubId, organizationId: bootstrap.user.organizationId } : null,
    fixture: bootstrap?.fixture ? { repository: bootstrap.fixture.repository, access: bootstrap.fixture.access } : null,
    warning,
  };

  if (json) {
    console.log(redact(JSON.stringify(summary), knownSecrets));

    return;
  }

  console.log(`DevSpace QA browser ready: ${session}`);
  console.log(`Persona: ${persona}${summary.user ? ` (user ${summary.user.id})` : ""}`);
  console.log(`Origin:  ${config.appUrl}  (MCP ${config.mcpUrl})`);
  console.log(`At:      ${summary.url}`);

  if (warning) console.log(`Warning: ${warning}`);
  console.log(`Drive it with: agent-browser --session ${session} snapshot -i`);
  console.log(`Close it with: agent-browser --session ${session} close`);
}

await runMain(main);
