/**
 * `pnpm qa:mcp`: a scripted MCP host. It connects to this worktree's Worker
 * with the official MCP SDK client and earns its token the way ChatGPT or
 * Claude do: discovery, dynamic client registration, authorize with
 * `resource=<mcp url>` and PKCE, consent, token exchange. The only shortcut is
 * the browser sign-in, replaced by the QA bootstrap's synthetic owner session.
 *
 *   pnpm qa:mcp -- tools
 *   pnpm qa:mcp -- call list_repos '{"limit":50}'
 *   pnpm qa:mcp -- run apps/mcp/qa/scenarios/smoke.json --var repo=Waishnav/devspace
 *
 * Every step is written, with tokens and secrets redacted, under qa/mcp/<run-id>/.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  REPO_ROOT,
  RUN_ID_PATTERN,
  type QaConfig,
  bootstrapOwner,
  fixtureWarning,
  isFixtureRepository,
  loadQaConfig,
  parseCli,
  redact,
  runMain,
} from "./lib.ts";

const USAGE = `Usage: pnpm qa:mcp -- [options] <command>

Commands:
  tools                      List the tools the owner sees, with their argument schemas
  call <tool> [json-args]    Call one tool
  run <scenario.json>        Run a scenario (see apps/mcp/qa/scenarios)
  token <file>               Write an owner access token to <file> (mode 0600), to hand a real
                             host such as \`claude -p\` a bearer token. That host is not under this
                             script's fixture guard: tell it to mutate only the fixture.

Options:
  --mcp-url <url>     This worktree's MCP origin (default: from apps/mcp/.dev.vars)
  --app-url <url>     This worktree's web origin (default: from apps/mcp/.dev.vars)
  --var <name=value>  Scenario variable; repeatable. \`repo\` defaults to the QA fixture
  --run-id <id>       Run label (default: random)
  --out <dir>         Evidence directory (default: qa/mcp/<run-id>)
  --json              Print a machine-readable summary
`;

/**
 * Tools that cannot change a GitHub repository. Any other tool (bash can push,
 * open PRs, or dispatch CI) runs only in a workspace this run opened on the
 * QA fixture repository; new tools are refused until they are classified here.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["list_repos", "open_workspace", "read", "show_changes"]);

// Registered like a hosted web client (ChatGPT, Claude): an https callback. It
// is never fetched; the code is read from the redirect's Location.
const REDIRECT_URL = "https://qa.devspace.invalid/oauth/callback";

const Step = z.object({
  name: z.string().optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.json()).default({}),
  expect: z
    .object({
      isError: z.boolean().optional(),
      contains: z.array(z.string()).optional(),
    })
    .default({}),
});

type Step = z.infer<typeof Step>;

const Scenario = z.object({
  name: z.string(),
  description: z.string().optional(),
  vars: z.record(z.string(), z.string()).default({}),
  steps: z.array(Step).min(1),
});

type ToolArgs = Step["args"];

/**
 * Fills `{{name}}` placeholders inside string values; unknown names are an
 * error. Works on the JSON text, with each value JSON-escaped, so substitution
 * can never change the arguments' structure.
 */
function substitute(args: ToolArgs, vars: ReadonlyMap<string, string>): ToolArgs {
  const text = JSON.stringify(args).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const replacement = vars.get(name);

    if (replacement === undefined) throw new Error(`Scenario variable {{${name}}} has no value; pass --var ${name}=...`);

    return JSON.stringify(replacement).slice(1, -1);
  });

  return Step.shape.args.parse(JSON.parse(text));
}

const RedirectBody = z.object({
  url: z.string().optional(),
  redirect_uri: z.string().optional(),
  redirectURI: z.string().optional(),
});

/** Better Auth redirects with a Location header, or with JSON `{ url }` for fetch callers. */
async function redirectTarget(response: Response): Promise<string | null> {
  const location = response.headers.get("location");

  if (location) return location;
  const body = RedirectBody.safeParse(await response.json().catch(() => null));

  if (!body.success) return null;

  return body.data.url ?? body.data.redirect_uri ?? body.data.redirectURI ?? null;
}

/** An in-memory OAuth client that completes the browser leg with the QA owner's session cookie. */
class QaOAuthClient implements OAuthClientProvider {
  clientInfo: OAuthClientInformationMixed | undefined;
  savedTokens: OAuthTokens | undefined;
  verifier = "";
  authorizationCode: string | undefined;
  readonly config: QaConfig;
  readonly cookieHeader: string;

  constructor(config: QaConfig, cookieHeader: string) {
    this.config = config;
    this.cookieHeader = cookieHeader;
  }

  get redirectUrl() {
    return REDIRECT_URL;
  }
  get clientMetadata() {
    return {
      client_name: "devspace-qa-mcp",
      redirect_uris: [REDIRECT_URL],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.clientInfo;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.clientInfo = info;
  }
  tokens() {
    return this.savedTokens;
  }
  saveTokens(tokens: OAuthTokens) {
    this.savedTokens = tokens;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }

  /** Plays the user's browser: follows authorize while signed in, then accepts consent. */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const authorize = await fetch(authorizationUrl, { headers: { cookie: this.cookieHeader }, redirect: "manual" });
    let target = await redirectTarget(authorize);

    if (!target) throw new Error(`authorize answered ${authorize.status} without a redirect.`);
    target = new URL(target, authorizationUrl).toString();

    if (target.startsWith(`${this.config.appUrl}/consent`)) {
      const consent = await fetch(`${this.config.mcpUrl}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { cookie: this.cookieHeader, origin: this.config.appUrl, "content-type": "application/json" },
        body: JSON.stringify({ accept: true, oauth_query: new URL(target).search.slice(1) }),
        redirect: "manual",
      });

      const next = await redirectTarget(consent);

      if (!next) throw new Error(`consent answered ${consent.status} without a redirect.`);
      target = next;
    } else if (target.startsWith(`${this.config.appUrl}/login`)) {
      throw new Error("authorize sent the signed-in QA owner to /login; the bootstrap session was not accepted.");
    }

    const redirect = new URL(target);

    if (`${redirect.origin}${redirect.pathname}` !== REDIRECT_URL) throw new Error(`OAuth ended at an unexpected URL: ${redirect.origin}${redirect.pathname}`);
    const error = redirect.searchParams.get("error");

    if (error) throw new Error(`Authorization failed: ${error} ${redirect.searchParams.get("error_description") ?? ""}`);
    const code = redirect.searchParams.get("code");

    if (!code) throw new Error("The OAuth redirect carried no authorization code.");
    this.authorizationCode = code;
  }
}

async function connect(config: QaConfig, provider: QaOAuthClient): Promise<Client> {
  const endpoint = new URL("/mcp", config.mcpUrl);
  const client = new Client({ name: "devspace-qa-mcp", version: "1.0.0" });

  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));

    return client;
  } catch (error) {
    if (!(error instanceof UnauthorizedError) || !provider.authorizationCode) throw error;
  }

  // As a host does after the user returns from the browser: exchange the code, reconnect.
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  await transport.finishAuth(provider.authorizationCode);
  const authed = new Client({ name: "devspace-qa-mcp", version: "1.0.0" });
  await authed.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));

  return authed;
}

/** Calls a tool; a transport or protocol failure becomes an error result, so the run still records it. */
async function callTool(client: Client, name: string, args: ToolArgs): Promise<CallToolResult> {
  try {
    return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: `call failed: ${error instanceof Error ? error.message : String(error)}` }] };
  }
}

function resultText(result: CallToolResult): string {
  return result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
}

const WorkspaceArgs = z.object({ workspace_id: z.string() });

interface StepRecord {
  readonly index: number;
  readonly name: string;
  readonly tool: string;
  readonly durationMs: number;
  readonly isError: boolean;
  readonly failures: ReadonlyArray<string>;
  readonly evidence: string;
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2), ["--json", "--help"]);
  const [command, first, second] = cli.positional;

  if (cli.switches.has("--help") || !command) {
    console.log(USAGE);

    return;
  }

  const runId = cli.flags.get("--run-id")?.[0] ?? randomUUID().slice(0, 8);

  if (!RUN_ID_PATTERN.test(runId)) throw new Error("--run-id must be 1-40 letters, digits or hyphens.");
  const json = cli.switches.has("--json");
  const config = loadQaConfig({ mcpUrl: cli.flags.get("--mcp-url")?.[0], appUrl: cli.flags.get("--app-url")?.[0] });

  let scenario: z.infer<typeof Scenario>;

  if (command === "token" && first) {
    const bootstrap = await bootstrapOwner(config);
    const provider = new QaOAuthClient(config, bootstrap.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "));
    const client = await connect(config, provider);
    await client.close();

    const token = provider.savedTokens?.access_token;

    if (!token) throw new Error("The OAuth flow finished without an access token.");
    await writeFile(resolve(first), token, { mode: 0o600 });
    console.log(`Wrote an access token for ${config.mcpUrl}/mcp to ${resolve(first)}${provider.savedTokens?.expires_in ? ` (expires in ${provider.savedTokens.expires_in}s)` : ""}.`);

    return;
  }

  if (command === "tools") scenario = { name: "tools", vars: {}, steps: [] };
  else if (command === "call" && first) {
    scenario = { name: `call ${first}`, vars: {}, steps: [{ tool: first, args: JSON.parse(second ?? "{}"), expect: {} }] };
  } else if (command === "run" && first) {
    scenario = Scenario.parse(JSON.parse(await readFile(resolve(first), "utf8")));
  } else throw new Error(`Unknown command: ${cli.positional.join(" ")}\n\n${USAGE}`);

  const vars = new Map([["repo", config.repository], ...Object.entries(scenario.vars)]);

  for (const pair of cli.flags.get("--var") ?? []) {
    const separator = pair.indexOf("=");

    if (separator < 1) throw new Error(`--var expects name=value, got ${pair}`);
    vars.set(pair.slice(0, separator), pair.slice(separator + 1));
  }

  const bootstrap = await bootstrapOwner(config);
  const cookieHeader = bootstrap.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  const provider = new QaOAuthClient(config, cookieHeader);

  const secrets = () => [
    config.secret,
    ...bootstrap.cookies.map((cookie) => cookie.value),
    provider.savedTokens?.access_token,
    provider.savedTokens?.refresh_token,
    provider.savedTokens?.id_token,
    provider.authorizationCode,
    provider.verifier,
  ];

  const outDir = resolve(cli.flags.get("--out")?.[0] ?? join(REPO_ROOT, "qa", "mcp", runId));
  await mkdir(outDir, { recursive: true });

  // Callers pass JSON text; every write is redacted with the secrets known so far.
  const writeEvidence = (file: string, json: string) => writeFile(join(outDir, file), redact(`${json}\n`, secrets()));

  const client = await connect(config, provider);
  const steps: StepRecord[] = [];
  const outputs: string[] = [];
  // Workspaces this run opened, by id, with their repository: the mutation guard's source of truth.
  const workspaces = new Map<string, string>();

  try {
    const tools = await client.listTools();
    await writeEvidence("00-tools.json", JSON.stringify(tools, null, 2));

    for (const [index, rawStep] of scenario.steps.entries()) {
      const step = { ...rawStep, args: substitute(rawStep.args, vars) };
      const evidence = `${String(index + 1).padStart(2, "0")}-${step.tool}.json`;
      const failures: string[] = [];

      if (!READ_ONLY_TOOLS.has(step.tool)) {
        const target = WorkspaceArgs.safeParse(step.args);
        const repository = target.success ? workspaces.get(target.data.workspace_id) : undefined;

        if (!repository || !isFixtureRepository(repository, config.repository)) {
          failures.push(
            `refused: ${step.tool} may change a repository, and QA only mutates ${config.repository}. ` +
              "Open the workspace on the fixture with open_workspace earlier in this run.",
          );
          await writeEvidence(evidence, JSON.stringify({ tool: step.tool, args: step.args, failures }, null, 2));
          steps.push({ index: index + 1, name: step.name ?? step.tool, tool: step.tool, durationMs: 0, isError: true, failures, evidence });
          break;
        }
      }

      const started = performance.now();
      const result = await callTool(client, step.tool, step.args);

      const durationMs = Math.round(performance.now() - started);
      const isError = result.isError === true;
      const text = resultText(result);

      if (step.tool === "open_workspace" && !isError) {
        const opened = /workspace (\S+) for (\S+)/.exec(text);

        if (opened?.[1] && opened[2]) {
          workspaces.set(opened[1], opened[2]);
          vars.set("workspace_id", opened[1]);
        }
      }

      if (isError !== (step.expect.isError ?? false)) failures.push(`expected isError=${step.expect.isError ?? false}, got ${isError}`);

      for (const needle of step.expect.contains ?? []) {
        if (!text.includes(needle)) failures.push(`expected output to contain ${JSON.stringify(needle)}`);
      }

      await writeEvidence(evidence, JSON.stringify({ tool: step.tool, args: step.args, expect: step.expect, durationMs, failures, result }, null, 2));
      steps.push({ index: index + 1, name: step.name ?? step.tool, tool: step.tool, durationMs, isError, failures, evidence });
      outputs.push(text);

      if (failures.length > 0) break;
    }

    const warning = fixtureWarning(bootstrap);

    const summary = {
      runId,
      scenario: scenario.name,
      mcpUrl: config.mcpUrl,
      appUrl: config.appUrl,
      fixture: config.repository,
      fixtureAccess: bootstrap.fixture?.access ?? null,
      warning,
      user: bootstrap.user.id,
      oauth: {
        clientRegistered: Boolean(provider.clientInfo?.client_id),
        tokenType: provider.savedTokens?.token_type ?? null,
        scope: provider.savedTokens?.scope ?? null,
      },
      server: client.getServerVersion() ?? null,
      tools: tools.tools.map((tool) => tool.name),
      steps,
      passed: steps.length === scenario.steps.length && steps.every((step) => step.failures.length === 0),
      evidence: outDir,
    };

    await writeEvidence("summary.json", JSON.stringify(summary, null, 2));

    if (json) {
      console.log(redact(JSON.stringify(summary), secrets()));
    } else {
      console.log(`MCP QA ${summary.passed ? "passed" : "FAILED"}: ${scenario.name} (run ${runId})`);
      console.log(`OAuth: registered client, token scope "${summary.oauth.scope ?? "?"}"`);

      if (warning) console.log(`Warning: ${warning}`);

      // One line per tool: its name, then the JSON Schema of its arguments.
      if (command === "tools") {
        for (const tool of tools.tools) {
          console.log(`${tool.name} ${JSON.stringify({ properties: tool.inputSchema.properties ?? {}, required: tool.inputSchema.required ?? [] })}`);
        }
      }

      for (const [index, step] of steps.entries()) {
        console.log(`${step.failures.length === 0 ? "✓" : "✗"} ${step.index}. ${step.name} (${step.durationMs} ms)`);

        for (const failure of step.failures) console.log(`    ${failure}`);

        if (command === "call" && outputs[index] !== undefined) console.log(redact(outputs[index], secrets()));
      }

      console.log(`Evidence: ${outDir}`);
    }

    if (!summary.passed) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

await runMain(main);
