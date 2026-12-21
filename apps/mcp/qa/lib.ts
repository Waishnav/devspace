/**
 * Shared pieces of the local QA scripts (`dev:seed`, `qa:dev`, `qa:browser`,
 * `qa:mcp`). They run with Node's built-in TypeScript type stripping, so keep
 * this file to erasable syntax. See .agents/skills/devspace-qa/SKILL.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";

export const MCP_ROOT = resolve(import.meta.dirname, "..");
export const REPO_ROOT = resolve(MCP_ROOT, "../..");
export const WEB_ROOT = join(REPO_ROOT, "apps/web");

export const MCP_DEV_VARS = join(MCP_ROOT, ".dev.vars");
export const WEB_ENV_LOCAL = join(WEB_ROOT, ".env.local");
export const STATE_DIR = join(MCP_ROOT, ".wrangler/state");
export const QA_STATE_FILE = join(MCP_ROOT, ".wrangler/qa-state.json");

/** The fixture QA may mutate. Read-only use of other repositories is fine. */
export const DEFAULT_QA_REPOSITORY = "Waishnav/devspace-test-env";

/** Owned by the primary checkout and tunneled publicly; a worktree never binds them. */
export const PRIMARY_PORTS: ReadonlySet<number> = new Set([7677, 7678]);

const BOOTSTRAP_PATH = "/api/dev/qa/bootstrap";
const SECRET_HEADER = "x-devspace-qa-secret";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const QaState = z.object({
  mcpPort: z.number().int(),
  webPort: z.number().int(),
  inspectorPort: z.number().int(),
  sourceRoot: z.string(),
  sourceCommit: z.string().nullable(),
  seededAt: z.string(),
});

export type QaState = z.infer<typeof QaState>;

export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};

  // SAFETY: util.parseEnv returns an object of string values keyed by variable name.
  return parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
}

export function readQaState(): QaState | null {
  if (!existsSync(QA_STATE_FILE)) return null;

  return QaState.parse(JSON.parse(readFileSync(QA_STATE_FILE, "utf8")));
}

export function git(cwd: string, args: ReadonlyArray<string>): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** The checkout this worktree was made from: the parent of the shared `.git` directory. */
export function primaryCheckoutRoot(): string {
  return dirname(git(REPO_ROOT, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}

/** QA talks to this worktree's own servers only, never a tunnel or deployed host. */
export function localOrigin(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`Pass ${flag} with the exact local origin, for example http://127.0.0.1:41234.`);
  const url = new URL(value);

  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${flag} must be a loopback origin (127.0.0.1, localhost or ::1), not ${url.hostname}.`);
  }

  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error(`${flag} must be an origin without path, query or credentials.`);
  }

  if (PRIMARY_PORTS.has(Number(url.port))) {
    throw new Error(`${flag} uses port ${url.port}, which belongs to the primary checkout. Use the origin \`pnpm dev:seed\` printed.`);
  }

  return url.origin;
}

export interface QaConfig {
  readonly mcpUrl: string;
  readonly appUrl: string;
  readonly secret: string;
  readonly repository: string;
}

/** Local origins and QA settings from this worktree's seeded `apps/mcp/.dev.vars`. */
export function loadQaConfig(overrides: { readonly mcpUrl?: string; readonly appUrl?: string } = {}): QaConfig {
  const vars = readEnvFile(MCP_DEV_VARS);
  const secret = vars.DEVSPACE_QA_BOOTSTRAP_SECRET;

  if (!secret || secret.length < 32) {
    throw new Error("This worktree has no DEVSPACE_QA_BOOTSTRAP_SECRET in apps/mcp/.dev.vars. Run `pnpm dev:seed` first.");
  }

  const seededMcp = localOrigin(vars.MCP_PUBLIC_URL, "MCP_PUBLIC_URL in apps/mcp/.dev.vars");
  const seededApp = localOrigin(vars.APP_URL, "APP_URL in apps/mcp/.dev.vars");
  const mcpUrl = localOrigin(overrides.mcpUrl ?? seededMcp, "--mcp-url");
  const appUrl = localOrigin(overrides.appUrl ?? seededApp, "--app-url");

  // Auth cookies, trusted origins and the consent redirect are all bound to the seeded origins.
  if (mcpUrl !== seededMcp || appUrl !== seededApp) {
    throw new Error(
      `This worktree is seeded for app ${seededApp} and MCP ${seededMcp}; got app ${appUrl} and MCP ${mcpUrl}. ` +
        "Start the servers with `pnpm qa:dev` and pass the origins it prints.",
    );
  }

  return { mcpUrl, appUrl, secret, repository: vars.DEVSPACE_QA_REPOSITORY || DEFAULT_QA_REPOSITORY };
}

export function isFixtureRepository(repository: string, fixture: string): boolean {
  return repository.toLowerCase() === fixture.toLowerCase();
}

const Bootstrap = z.object({
  persona: z.literal("owner"),
  cookies: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
      path: z.string(),
      httpOnly: z.boolean(),
      secure: z.boolean(),
      sameSite: z.enum(["Lax", "Strict", "None"]),
      expires: z.number().optional(),
    }),
  ),
  user: z.object({
    id: z.string(),
    githubId: z.string(),
    organizationId: z.string().nullable(),
    role: z.string().nullable(),
  }),
  fixture: z
    .object({
      repository: z.string(),
      access: z.enum(["installed", "not_installed", "no_token", "token_rejected", "unknown"]).nullable(),
      installUrl: z.string().nullable(),
    })
    .nullable(),
});

export type Bootstrap = z.infer<typeof Bootstrap>;

/** Signs in as the `owner` persona through the Worker's local QA bootstrap. */
export async function bootstrapOwner(config: QaConfig): Promise<Bootstrap> {
  let response: Response;

  try {
    response = await fetch(`${config.mcpUrl}${BOOTSTRAP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [SECRET_HEADER]: config.secret },
      body: JSON.stringify({ persona: "owner" }),
    });
  } catch (error) {
    throw new Error(`Nothing answers at ${config.mcpUrl}. Start the worktree servers with \`pnpm qa:dev\`.`, { cause: error });
  }

  if (response.status === 404) {
    throw new Error(
      [
        `The QA bootstrap is not available at ${config.mcpUrl} (404). Check that:`,
        "- the Worker runs from this worktree via `pnpm qa:dev` (not a production build),",
        "- it was started after `pnpm dev:seed` wrote DEVSPACE_QA_BOOTSTRAP_SECRET; restart it if not.",
      ].join("\n"),
    );
  }

  if (!response.ok) {
    throw new Error(`QA bootstrap failed (${response.status}): ${await response.text()}`);
  }

  return Bootstrap.parse(await response.json());
}

/** A human hint when the GitHub App cannot see the fixture repository, else null. */
export function fixtureWarning(bootstrap: Bootstrap): string | null {
  const fixture = bootstrap.fixture;

  if (!fixture || fixture.access === "installed") return null;

  switch (fixture.access) {
    case "not_installed":
      return `The DevSpace GitHub App is not installed on ${fixture.repository}, so QA cannot use it yet. Ask the user to install it${fixture.installUrl ? ` at ${fixture.installUrl}` : ""}.`;
    case "no_token":
      return "The owner user has no GitHub token in local D1. Sign in with GitHub in the primary checkout, then run `pnpm dev:seed --reset`.";
    case "token_rejected":
      return "GitHub rejected the owner's app user token (expired or revoked). Sign in again in the primary checkout, then run `pnpm dev:seed --reset`.";
    default:
      return `Could not check GitHub App access to ${fixture.repository}.`;
  }
}

/** Removes every occurrence of the given secrets (and their URL-encoded forms) from text. */
export function redact(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let result = text;

  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue;

    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      result = result.split(form).join("[redacted]");
    }
  }

  return result;
}

export const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,39}$/;

/** Minimal `--flag value` / `--switch` / positional parser shared by the QA CLIs. */
export function parseCli(
  argv: ReadonlyArray<string>,
  switches: ReadonlyArray<string>,
) {
  const flags = new Map<string, string[]>();
  const seen = new Set<string>();
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === undefined || argument === "--") continue;

    if (!argument.startsWith("-")) {
      positional.push(argument);
      continue;
    }

    if (argument === "-h" || switches.includes(argument)) {
      seen.add(argument === "-h" ? "--help" : argument);
      continue;
    }

    const value = argv[index + 1];

    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${argument}`);
    flags.set(argument, [...(flags.get(argument) ?? []), value]);
    index += 1;
  }

  return { flags, switches: seen, positional };
}

export async function runMain(main: () => Promise<void>): Promise<void> {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
