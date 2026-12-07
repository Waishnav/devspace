#!/usr/bin/env node
import { isJsonString, optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { createRequire } from "node:module";
import { stdin as input, stdout as output } from "node:process";
import { resolve } from "node:path";
import type { Result as BetterResult } from "better-result";
import * as prompts from "@clack/prompts";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { satisfies } from "semver";
import {
  AGENT_SKILL_INSTALL_TARGETS,
  installAgentsSkill,
  renderAgentsSkill,
} from "./agents-skill.js";
import { loadAgentConfig, loadConfig, publicUrl } from "./config.js";
import type { AgentConfig, ServerConfig } from "./config.js";
import { resolveCliWorkspaceContext } from "./cli-workspace.js";
import {
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import {
  buildLocalAgentCatalog,
  buildLocalAgentProviderStatuses,
  formatLocalAgentProviderStatusSummary,
} from "./local-agent-catalog.js";
import { loadLocalAgentProfiles } from "./local-agent-profiles.js";
import { disabledSubagentsConfig, resolveSubagentsConfig } from "./local-agent-config.js";
import {
  parseAgentWaitTimeout,
  parseLocalAgentContinueArgs,
  parseLocalAgentRunArgs,
} from "./local-agent-targets.js";
import { createLocalAgentClient } from "./local-agent-client.js";
import { toAgentErrorPayload, type LocalAgentError } from "./local-agent-errors.js";
import {
  agentObservationExitCode,
  formatAgentCommandError,
  formatAgentObservation,
  formatAgentTurnEvent,
  formatAgentReceipt,
  formatAgentSummary,
  formatAgentModels,
  formatAgentTargetCatalog,
  type AgentModelsOutput,
  presentAgentObservation,
  presentAgentReceipt,
  presentAgentSummary,
  presentAgentTargetCatalog,
} from "./local-agent-presentation.js";
import {
  type InitAnswers,
  type InitFlags,
  type OnboardingDestination,
  SUBAGENT_SKILL_INSTALL_COMMAND,
  isNonInteractiveInit,
  parseInitArgs,
  resolveInitAnswers,
  resolveOnboardingUsage,
  updateOnboardingSubagentsConfig,
  usesChatGpt,
  usesCodingAgents,
} from "./onboarding.js";
import {
  generateOwnerToken,
  loadDevspaceFiles,
  setDevspaceConfigValue,
  setDevspaceConfigValues,
  writeDevspaceAuth,
} from "./user-config.js";
import { expandHomePath } from "./roots.js";
import { readReviewRef } from "./review-checkpoints.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { logEvent } from "./logger.js";
import { pruneStaleManagedWorktrees } from "./worktree-prune.js";
import { runWorkflowCommand } from "./workflow-cli.js";
import { workflowsEnabled } from "./workflow-flag.js";
import { isManagedWorkflowWorkspace } from "./workflow-workspaces.js";

type Command =
  | "serve"
  | "init"
  | "doctor"
  | "config"
  | "worktrees"
  | "agents"
  | "workflow"
  | "show-changes"
  | "help"
  | "version";

const require = createRequire(import.meta.url);

// SAFETY: package.json always declares engines.node; it is the single source for the supported range.
const SUPPORTED_NODE_RANGE = (require("../package.json") as { engines: { node: string } }).engines.node;

async function main(argv: string[]): Promise<void> {
  assertSupportedNode();

  const [rawCommand, ...args] = argv;
  const command = normalizeCommand(rawCommand);

  switch (command) {
    case "serve":
      await ensureConfigured();
      await serve();

      return;
    case "init":
      await runInit(parseInitArgs(args));

      return;
    case "doctor":
      await runDoctor();

      return;
    case "config":
      runConfigCommand(args);

      return;
    case "worktrees":
      await runWorktreesCommand(args);

      return;
    case "agents":
      await runAgentsCommand(args);

      return;
    case "workflow": {
      const { args: commandArgs, json } = extractJsonOption(args);
      await runWorkflowCommand(commandArgs, json);

      return;
    }

    case "show-changes":
      await runShowChanges(args);

      return;
    case "help":
      printHelp();

      return;
    case "version":
      printVersion();

      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";

  if (
    command === "init"
    || command === "doctor"
    || command === "config"
    || command === "worktrees"
    || command === "agents"
    || command === "show-changes"
  ) return command;

  if (command === "workflow" && workflowsEnabled()) return command;

  if (command === "help" || command === "--help" || command === "-h") return "help";

  if (command === "version" || command === "--version" || command === "-v") return "version";
  throw new Error(`Unknown command: ${command}`);
}

async function ensureConfigured(): Promise<void> {
  const files = loadDevspaceFiles();

  if (files.migratedLegacyConfig) {
    console.log(`Migrated legacy configuration to ${files.configPath}`);
  }

  if (files.configExists && files.authExists) return;

  if (process.env.DEVSPACE_OAUTH_OWNER_TOKEN) return;

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      [
        "DevSpace is not configured and this terminal is non-interactive.",
        "",
        "Run:",
        "  devspace init",
        "",
        "Setup questions can also be answered with flags, for example:",
        "  devspace init --public-url https://your-tunnel-host.example.com --roots ~/work",
        "",
        "Or provide DEVSPACE_OAUTH_OWNER_TOKEN.",
      ].join("\n"),
    );
  }

  await runInit({ force: false, yes: false, json: false });
}

async function runInit(flags: InitFlags): Promise<void> {
  const files = loadDevspaceFiles();
  const nonInteractive = isNonInteractiveInit(flags, Boolean(input.isTTY && output.isTTY));

  if (!flags.force && files.configExists && files.authExists) {
    if (flags.json) {
      console.log(JSON.stringify({
        status: "already_configured",
        config_path: files.configPath,
        next_steps: ["Run `devspace init --force` with your answers to update it."],
      }, null, 2));
    } else {
      console.log(`DevSpace is already configured at ${files.dir}`);
      console.log("Run `devspace init --force` to update it.");
    }

    return;
  }

  const currentSubagents = resolveSubagentsConfig(files.config.subagents ?? disabledSubagentsConfig());
  const availability = getLocalAgentProviderAvailabilitySnapshot(process.env, currentSubagents);

  const configuredProviders = currentSubagents.providers
    .filter((provider) => provider.enabled)
    .map((provider) => provider.id);

  const defaults = {
    providers: configuredProviders.length > 0
      ? configuredProviders
      : availability.filter((provider) => provider.available).map((provider) => provider.name),
    knownProviders: availability.map((provider) => provider.name),
    roots: files.config.workspaces.allowedRoots,
    publicUrl: files.config.server.publicBaseUrl ?? null,
  };

  if (nonInteractive) {
    const answers = resolveInitAnswers(flags, defaults);
    const publicUrlError = answers.publicUrl ? validateRequiredPublicBaseUrl(answers.publicUrl) : undefined;

    if (publicUrlError) throw new Error(`--public-url: ${publicUrlError}`);
    const result = applyInitAnswers(files, currentSubagents, answers);

    const unavailable = availability
      .filter((provider) => result.providers.includes(provider.name) && !provider.available)
      .map((provider) => `${provider.name} (${provider.reason ?? "provider preflight failed"})`);

    printInitResult(result, files.authPath, unavailable, flags.json);

    return;
  }

  try {
    prompts.intro("DevSpace setup");
    const destinations: OnboardingDestination[] = [defaults.publicUrl ? "chatgpt" : "coding-agents"];
    // A person confirms the prompt's root, so the current directory is a fine suggestion there.
    const roots = defaults.roots.length > 0 ? defaults.roots : [process.cwd()];

    const result = applyInitAnswers(
      files,
      currentSubagents,
      await promptInitAnswers({ ...defaults, roots, destinations }, availability, files.config.server.port),
    );

    printInteractiveInitResult(result);
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");

      return;
    }

    throw error;
  }
}

async function promptInitAnswers(
  defaults: { destinations: OnboardingDestination[]; providers: string[]; roots: string[]; publicUrl: string | null },
  availability: ReturnType<typeof getLocalAgentProviderAvailabilitySnapshot>,
  port: number,
): Promise<InitAnswers> {
  const destinationAnswer = await prompts.multiselect({
    message: "Where do you want to use DevSpace?",
    options: [
      {
        value: "chatgpt",
        label: "ChatGPT",
        hint: "Connect ChatGPT to projects on this computer.",
      },
      {
        value: "coding-agents",
        label: "Coding Agents",
        hint: "Use DevSpace from Codex, Claude Code, OpenCode, Pi, and similar tools.",
      },
    ],
    initialValues: defaults.destinations,
    required: true,
  });

  if (prompts.isCancel(destinationAnswer)) throw new SetupCancelledError();
  // SAFETY: The surrounding checks or construction already match this type.
  const usage = resolveOnboardingUsage(destinationAnswer as OnboardingDestination[]);
  let roots: string[] | undefined;
  let publicUrl: string | undefined;

  if (usesChatGpt(usage)) {
    const defaultRoots = defaults.roots.join(", ");

    roots = (await textPrompt({
      message: `Which project folders can DevSpace access? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    })).split(",");

    prompts.note(
      [
        `Point your HTTPS tunnel or reverse proxy to http://127.0.0.1:${port}.`,
        "Paste its public URL below.",
        "",
        "Example: https://your-tunnel-host.example.com",
      ].join("\n"),
      "Connect ChatGPT",
    );
    publicUrl = await textPrompt({
      message: defaults.publicUrl
        ? `What public URL will ChatGPT connect to? Press Enter to keep ${defaults.publicUrl}`
        : "What public URL will ChatGPT connect to?",
      placeholder: defaults.publicUrl ?? "https://your-tunnel-host.example.com",
      defaultValue: defaults.publicUrl ?? "",
      validate: validateRequiredPublicBaseUrl,
    });
  }

  prompts.log.info(
    "DevSpace can delegate work to these agents from ChatGPT or another coding agent.",
  );

  const providerAnswer = await prompts.multiselect({
    message: "Which agents can DevSpace use as subagents?",
    options: availability.map((provider) => ({
      value: provider.name,
      label: provider.name,
      hint: provider.available
        ? provider.note ?? "available"
        : `unavailable: ${provider.reason ?? "provider preflight failed"}`,
    })),
    initialValues: defaults.providers,
    // An MCP host works without subagents, so only a subagents-only setup must pick one.
    required: !usesChatGpt(usage),
  });

  if (prompts.isCancel(providerAnswer)) throw new SetupCancelledError();

  // SAFETY: The surrounding checks or construction already match this type.
  return { usage, providers: providerAnswer as string[], roots, publicUrl };
}

interface InitResult {
  configPath: string;
  usage: InitAnswers["usage"];
  providers: string[];
  allowedRoots?: string[];
  publicBaseUrl?: string;
  ownerToken: string;
}

/** Persist setup answers, from prompts or flags, and return what was written. */
function applyInitAnswers(
  files: ReturnType<typeof loadDevspaceFiles>,
  currentSubagents: ReturnType<typeof resolveSubagentsConfig>,
  answers: InitAnswers,
): InitResult {
  const allowedRoots = answers.roots
    ?.map((root) => root.trim())
    .filter(Boolean)
    .map((root) => resolve(expandHomePath(root)));

  const publicBaseUrl = answers.publicUrl ? normalizePublicBaseUrl(answers.publicUrl) : undefined;
  const auth = { ownerToken: files.auth.ownerToken ?? generateOwnerToken() };

  setDevspaceConfigValues([
    { path: ["server", "port"], value: files.config.server.port },
    ...(publicBaseUrl ? [{ path: ["server", "publicBaseUrl"], value: publicBaseUrl }] : []),
    ...(allowedRoots ? [{ path: ["workspaces", "allowedRoots"], value: allowedRoots }] : []),
    { path: ["subagents"], value: updateOnboardingSubagentsConfig(currentSubagents, answers.providers) },
  ]);
  writeDevspaceAuth(auth);

  return {
    configPath: files.configPath,
    usage: answers.usage,
    providers: answers.providers,
    allowedRoots,
    publicBaseUrl,
    ownerToken: auth.ownerToken,
  };
}

function initNextSteps(result: InitResult): string[] {
  return [
    ...(usesChatGpt(result.usage) ? ["Run `devspace serve` (restart it if it is already running), then connect ChatGPT."] : []),
    ...(usesCodingAgents(result.usage) ? [`Install the Subagents skill: ${SUBAGENT_SKILL_INSTALL_COMMAND}`] : []),
  ];
}

/** `devspace init --json` output; the MCP fields appear only when an MCP host is set up. */
interface InitReport {
  status: "configured";
  config_path: string;
  providers: string[];
  unavailable_providers: string[];
  next_steps: string[];
  allowed_roots?: string[];
  mcp_url?: string;
  /** Where the owner password lives; it is never printed here, so it stays out of tool logs. */
  owner_password_file?: string;
}

function printInitResult(result: InitResult, authPath: string, unavailable: string[], json: boolean): void {
  const chatGpt = usesChatGpt(result.usage);

  if (json) {
    const report: InitReport = {
      status: "configured",
      config_path: result.configPath,
      providers: result.providers,
      unavailable_providers: unavailable,
      next_steps: initNextSteps(result),
    };

    if (chatGpt) {
      report.allowed_roots = result.allowedRoots;
      report.mcp_url = publicUrl(result.publicBaseUrl!, "mcp");
      report.owner_password_file = authPath;
    }

    console.log(JSON.stringify(report, null, 2));

    return;
  }

  console.log([
    `DevSpace is configured at ${result.configPath}`,
    `Subagents: ${result.providers.join(", ")}`,
    ...unavailable.map((provider) => `Warning: ${provider} is not available yet.`),
    ...(chatGpt ? [
      `Project folders: ${result.allowedRoots!.join(", ")}`,
      `ChatGPT connection URL: ${publicUrl(result.publicBaseUrl!, "mcp")}`,
      `Owner password: stored in ${authPath}. You enter it when ChatGPT asks to approve DevSpace access.`,
    ] : []),
    ...initNextSteps(result),
  ].join("\n"));
}

function printInteractiveInitResult(result: InitResult): void {
  const lines = [
    ...(result.allowedRoots ? [`Project folders: ${result.allowedRoots.join(", ")}`] : []),
    `Subagents: ${result.providers.join(", ")}`,
    ...(result.publicBaseUrl ? [`ChatGPT connection URL: ${publicUrl(result.publicBaseUrl, "mcp")}`] : []),
  ];

  prompts.note(lines.join("\n"), "DevSpace is ready");

  if (usesChatGpt(result.usage)) {
    prompts.note(
      [
        `Owner password: ${result.ownerToken}`,
        "Use this when ChatGPT asks you to approve DevSpace access.",
      ].join("\n"),
      "Owner password",
    );
  }

  if (usesCodingAgents(result.usage)) {
    prompts.note(
      [
        SUBAGENT_SKILL_INSTALL_COMMAND,
        "",
        "The Skills CLI will let you choose which Coding Agents receive it.",
      ].join("\n"),
      "Install the Subagents skill",
    );
  }

  const nextSteps = [
    usesChatGpt(result.usage) ? "Run `devspace serve`, then connect ChatGPT." : undefined,
    usesCodingAgents(result.usage) ? "Run the skill command above before delegating from your Coding Agents." : undefined,
  ].filter(Boolean).join(" ");

  prompts.outro(nextSteps);
}

async function serve(): Promise<void> {
  const config = loadConfig();
  await runStartupWorktreeCleanup(config);
  const { configureHttpServer, createServer } = await import("./server.js");
  const { workspaceWebUrl } = await import("./workspace-web.js");
  const { app, close, localAgentProviders } = createServer(config);

  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`devspace listening on http://${config.host}:${config.port}/mcp`);
    console.log(`public base url: ${config.publicBaseUrl}`);
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`allowed hosts: ${config.allowedHosts.join(", ")}`);

    if (config.allowedHosts.includes("*")) {
      console.warn("warning: Host header allowlist is disabled because server.allowedHosts contains '*'");
    }

    console.log("auth: Owner password approval required");
    console.log(`workspace pages: ${workspaceWebUrl(config)} (sign in with the owner password)`);
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`subagent providers: ${formatLocalAgentProviderStatusSummary(localAgentProviders)}`);
  });

  configureHttpServer(httpServer);

  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };

  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };

  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

async function runStartupWorktreeCleanup(config: ServerConfig): Promise<void> {
  try {
    const cleanup = await pruneStaleManagedWorktrees(config);

    if (cleanup.isErr()) {
      logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
        error: cleanup.error.message,
        operation: cleanup.error.operation,
      });

      return;
    }

    const result = cleanup.value;
    const preserved = result.removed.filter((entry) => entry.recoveryRef).length;

    if (result.removed.length > 0 || result.missing.length > 0 || result.skipped.length > 0) {
      logEvent(config.logging, "info", "managed_worktree_cleanup", {
        removed: result.removed.length,
        recoveryRefs: preserved,
        missingSessions: result.missing.length,
        skippedUntracked: result.skipped.length,
      });
    }

    for (const failure of result.failed) {
      logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
        workspaceId: failure.workspaceId,
        error: failure.error.message,
        operation: failure.error.operation,
      });
    }
  } catch (error) {
    logEvent(config.logging, "warn", "managed_worktree_cleanup_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runDoctor(): Promise<void> {
  const files = loadDevspaceFiles();
  console.log(`Config dir: ${files.dir}`);
  console.log(`Config file: ${files.configExists ? files.configPath : "missing"}`);
  console.log(`Auth file: ${files.authExists ? files.authPath : "missing"}`);
  console.log(`Node: ${process.version} (${nodeVersionStatus()})`);
  console.log(`Platform: ${process.platform} ${process.arch}`);
  console.log(`Git: ${checkGitAvailable()}`);
  console.log(`Bash shell: ${checkBashShell()}`);
  console.log(`SQLite: ${await checkSqlite()}`);

  try {
    const config = loadConfig();
    console.log(`Local MCP URL: http://${config.host}:${config.port}/mcp`);
    console.log(`Public MCP URL: ${publicUrl(config.publicBaseUrl, "mcp")}`);
    console.log(`Allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`Allowed hosts: ${config.allowedHosts.join(", ")}`);

    const providers = buildLocalAgentProviderStatuses(
      config.subagents,
      getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
    );

    console.log(`Subagents: ${config.subagents.enabled ? "enabled" : "disabled"}`);
    console.log(`Subagent providers: ${formatLocalAgentProviderStatusSummary(providers)}`);
  } catch (error) {
    console.log(`Config status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function runConfigCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  const files = loadDevspaceFiles();

  if (!subcommand || subcommand === "get") {
    console.log(JSON.stringify(files.config, null, 2));

    return;
  }

  if (subcommand !== "set") {
    throw new Error(`Unknown config command: ${subcommand}`);
  }

  if (key !== "publicBaseUrl") {
    throw new Error("Only `devspace config set publicBaseUrl <url|null>` is supported right now.");
  }

  const value = rest.join(" ").trim();

  if (!value) {
    throw new Error("Missing publicBaseUrl value.");
  }

  setDevspaceConfigValue(
    ["server", "publicBaseUrl"],
    normalizeOptionalPublicBaseUrl(value),
  );
  console.log(`Updated ${files.configPath}`);
  console.log("Restart `devspace serve` to apply this change to a running server.");
}

async function runWorktreesCommand(args: string[]): Promise<void> {
  const [subcommand, ...extra] = args;

  if (subcommand !== "prune" || extra.length > 0) {
    throw new Error("Usage: devspace worktrees prune");
  }

  const cleanup = await pruneStaleManagedWorktrees(loadConfig());

  if (cleanup.isErr()) {
    console.warn(`Failed to prune managed worktrees: ${cleanup.error.message}`);
    process.exitCode = 1;

    return;
  }

  const result = cleanup.value;
  const preserved = result.removed.filter((entry) => entry.recoveryRef).length;
  console.log(`Pruned ${result.removed.length} stale managed worktree${result.removed.length === 1 ? "" : "s"}.`);

  if (preserved > 0) console.log(`Preserved ${preserved} recovery ref${preserved === 1 ? "" : "s"}.`);

  if (result.missing.length > 0) {
    console.log(`Cleared ${result.missing.length} missing worktree session${result.missing.length === 1 ? "" : "s"}.`);
  }

  if (result.skipped.length > 0) {
    console.log(`Skipped ${result.skipped.length} worktree${result.skipped.length === 1 ? "" : "s"} with untracked files.`);
  }

  for (const failure of result.failed) {
    console.warn(`Failed to prune ${failure.workspaceId}: ${failure.error.message}`);
  }

  if (result.failed.length > 0) process.exitCode = 1;
}

function printHelp(): void {
  console.log(
    [
      "DevSpace",
      "",
      "Usage:",
      "  devspace                 Run first-time setup if needed, then start the server",
      "  devspace serve           Start the server",
      "  devspace init [--yes] [--providers <id,...>] [--public-url <url>] [--roots <path,...>] [--force] [--json]",
      "                           Create or update ~/.devspace/config.jsonc and auth.json",
      "  devspace doctor          Show config, runtime, and native dependency status",
      "  devspace config get      Print persisted config",
      "  devspace config set publicBaseUrl <url|null>",
      "  devspace worktrees prune Prune managed worktrees unused for 3 days",
      "  devspace show-changes <review-ref> [--json]",
      "  devspace agents targets [--json]  List usable subagent providers and profiles",
      "  devspace agents ls       List subagent sessions",
      "  devspace agents run <profile-or-provider> [options] [--worktree [--branch <name>]] <prompt>",
      "  devspace agents continue <id> [options] <prompt>",
      "  devspace agents show <id> [--json]",
      "  devspace agents wait <id>... [--timeout <seconds>] [--json]",
      "  devspace agents stop <id> [--json]",
      "  devspace agents events <id> [--turn <turn-id>] [--follow] [--json]",
      "  devspace agents skill [--install <claude-code|codex|cursor|opencode|agents> [--project]]",
      "  devspace agents daemon <status|stop|logs>",
      ...(workflowsEnabled() ? ["  devspace workflow <run|status|wait|calls|call|events|cancel|ls> [--json]"] : []),
      "  devspace -v, --version   Print the installed version",
      "",
      "For temporary tunnels:",
      "  devspace config set publicBaseUrl https://example.trycloudflare.com",
      "  devspace serve",
    ].join("\n"),
  );
}

async function runShowChanges(args: string[]): Promise<void> {
  const { args: commandArgs, json } = extractJsonOption(args);
  const [reviewRef, ...extra] = commandArgs;

  if (!reviewRef || extra.length > 0) {
    throw new Error("Usage: devspace show-changes <review-ref> [--json]");
  }

  const config = loadConfig();
  const scope = resolveCliWorkspaceContext(config.allowedRoots);
  const review = await readReviewRef(scope.workspaceRoot, reviewRef);

  if (json) {
    printJson(review);

    return;
  }

  console.log(review.patch || review.result);
}

async function runAgentsCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  // Agents call `--help` on every subcommand; answer with the usage instead of a parse error.
  const terminator = rest.indexOf("--");
  const optionArgs = terminator === -1 ? rest : rest.slice(0, terminator);

  if (subcommand !== undefined && optionArgs.some((arg) => arg === "--help" || arg === "-h")) {
    printAgentsHelp();

    return;
  }

  const { args: commandArgs, json } = extractJsonOption(rest);

  switch (subcommand) {
    case "ls":
    case "list":
      await runAgentWorkflowCommand(json, () => runAgentsList(commandArgs, json));

      return;
    case "run":
      await runAgentWorkflowCommand(json, () => runAgentsRun(commandArgs, json));

      return;
    case "continue":
      await runAgentWorkflowCommand(json, () => runAgentsContinue(commandArgs, json));

      return;
    case "show":
      await runAgentWorkflowCommand(json, () => runAgentsShow(commandArgs, json));

      return;
    case "wait":
      await runAgentWorkflowCommand(json, () => runAgentsWait(commandArgs, json));

      return;
    case "stop":
      await runAgentWorkflowCommand(json, () => runAgentsStop(commandArgs, json));

      return;
    case "events":
      await runAgentWorkflowCommand(json, () => runAgentsEvents(commandArgs, json));

      return;
    case "targets":
      await runAgentWorkflowCommand(json, () => runAgentsTargets(commandArgs, json));

      return;
    case "models":
      await runAgentWorkflowCommand(json, () => runAgentsModels(commandArgs, json));

      return;
    case "daemon":
      await runAgentsDaemon(commandArgs, json);

      return;
    case "skill":
      await runAgentWorkflowCommand(json, async () => runAgentsSkill(commandArgs));

      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printAgentsHelp();

      return;
    default:
      writeAgentWorkflowError(`Unknown agents command: ${subcommand}`, json);
  }
}

function resolveAgentCliWorkspaceContext(config: AgentConfig) {
  return resolveCliWorkspaceContext(
    config.allowedRoots,
    process.env,
    process.cwd(),
    workflowsEnabled() ? (root, id) => isManagedWorkflowWorkspace(config, root, id) : undefined,
  );
}

async function runAgentsTargets(args: string[], json: boolean): Promise<void> {
  if (args.length > 0) throw new Error("Usage: devspace agents targets [--json]");
  const config = loadAgentConfig();
  const scope = resolveAgentCliWorkspaceContext(config);
  const profiles = await loadLocalAgentProfiles(config, scope.workspaceRoot);

  const providers = buildLocalAgentProviderStatuses(
    config.subagents,
    getLocalAgentProviderAvailabilitySnapshot(process.env, config.subagents),
  );

  const catalog = buildLocalAgentCatalog(config.subagents, profiles, providers);
  const output = presentAgentTargetCatalog(catalog);

  if (json) printJson(output);
  else printAgentXml(formatAgentTargetCatalog(output));
}

/** Asks each enabled provider (or the named one, enabled or not) which models it offers here. */
async function runAgentsModels(args: string[], json: boolean): Promise<void> {
  if (args.length > 1) throw new Error("Usage: devspace agents models [provider] [--json]");
  const [name] = args;
  const config = loadAgentConfig();
  const { workspaceRoot } = resolveAgentCliWorkspaceContext(config);
  // Loaded on demand: the adapters pull in every provider SDK, which other commands never need.
  const { createLocalAgentDrivers, createLocalAgentProviderRegistry } = await import("./local-agent-adapters.js");
  const { providerErrorDetail } = await import("./local-agent-events.js");
  const { defaultDriverForProviderId } = await import("./local-agent-provider.js");
  const drivers = createLocalAgentDrivers({ subagents: config.subagents });

  const selected = name
    ? drivers.filter((driver) => driver.providerInstanceId === name)
    : drivers.filter((driver) => config.subagents.providers.some((provider) => provider.id === driver.providerInstanceId && provider.enabled));

  // A built-in provider left out of config is still answerable by name, with its default settings.
  const builtInDriver = name && selected.length === 0 ? defaultDriverForProviderId(name) : undefined;

  if (name && builtInDriver) {
    selected.push(createLocalAgentProviderRegistry().create({ id: name, driver: builtInDriver, enabled: true }, undefined, process.env));
  }

  if (name && selected.length === 0) throw new Error(`Unknown subagent provider: ${name}.`);

  const detail = (error: Parameters<typeof providerErrorDetail>[0]) => {
    const text = providerErrorDetail(error);

    return text ? { detail: text } : undefined;
  };

  const results: AgentModelsOutput[] = await Promise.all(selected.map(async (driver) => {
    const models = await driver.listModels!(workspaceRoot);

    return models.isOk()
      ? { provider: driver.providerInstanceId, models: models.value }
      : {
        provider: driver.providerInstanceId,
        error: {
          code: models.error.code,
          message: models.error.message,
          ...optionalFields(detail(models.error)),
        },
      };
  }));

  if (json) printJson(results);
  else printAgentXml(formatAgentModels(results));
}

async function runAgentsList(args: string[], json: boolean): Promise<void> {
  if (args.length > 0) throw new Error("Usage: devspace agents ls [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const result = await client.list(resolveAgentCliWorkspaceContext(config));
  const agents = presentAgentWorkflowResult(result, json);

  if (!agents) return;

  const summaries = agents.map(presentAgentSummary);

  if (json) {
    printJson(summaries);

    return;
  }

  printAgentXml(summaries.map(formatAgentSummary).join("\n"));
}

async function runAgentsRun(args: string[], json: boolean): Promise<void> {
  const parsed = parseLocalAgentRunArgs(args);
  const config = loadAgentConfig();
  const scope = resolveAgentCliWorkspaceContext(config);
  const client = createLocalAgentClient(config);

  const result = await client.start({
    agentId: parsed.requestId,
    target: parsed.target,
    prompt: parsed.prompt,
    workspaceRoot: scope.workspaceRoot,
    workspaceId: scope.workspaceId,
    model: parsed.model,
    effort: parsed.effort,
    writeMode: parsed.writeMode,
    worktree: parsed.worktree,
  });

  const record = presentAgentWorkflowResult(result, json);

  if (!record) return;

  if (parsed.wait) {
    await waitForStartedAgent(client, record.id, scope, parsed.timeoutMs, json);

    return;
  }

  const receipt = presentAgentReceipt(record);

  if (json) {
    printJson(receipt);

    return;
  }

  printAgentXml(formatAgentReceipt(receipt));
}

async function runAgentsContinue(args: string[], json: boolean): Promise<void> {
  const parsed = parseLocalAgentContinueArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);

  const result = await client.continue(parsed.agentId, parsed.prompt, {
    model: parsed.model,
    effort: parsed.effort,
    writeMode: parsed.writeMode,
  }, scope);

  const record = presentAgentWorkflowResult(result, json);

  if (!record) return;

  if (parsed.wait) {
    await waitForStartedAgent(client, record.id, scope, parsed.timeoutMs, json);

    return;
  }

  const receipt = presentAgentReceipt(record);

  if (json) {
    printJson(receipt);

    return;
  }

  printAgentXml(formatAgentReceipt(receipt));
}

async function runAgentsShow(args: string[], json: boolean): Promise<void> {
  const [id, ...extra] = args;

  if (!id || extra.length > 0) throw new Error("Usage: devspace agents show <id> [--json]");

  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const initial = await client.get(id, scope);
  const record = presentAgentWorkflowResult(initial, json);

  if (!record) return;

  const observation = presentAgentObservation(record);

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
}

async function runAgentsWait(args: string[], json: boolean): Promise<void> {
  const { ids, timeoutMs } = parseAgentsWaitArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const results = presentAgentWorkflowResult(await client.wait(ids, scope, timeoutMs), json);

  if (!results) return;

  if (json) printJson(results);
  else printAgentXml(results.map(formatAgentObservation).join("\n"));
  process.exitCode = agentObservationExitCode(results);
}

/** `run --wait` and `continue --wait`: print the single observation, not an array, and exit by outcome. */
async function waitForStartedAgent(
  client: ReturnType<typeof createLocalAgentClient>,
  id: string,
  scope: ReturnType<typeof resolveAgentCliWorkspaceContext>,
  timeoutMs: number | undefined,
  json: boolean,
): Promise<void> {
  const results = presentAgentWorkflowResult(await client.wait([id], scope, timeoutMs), json);
  const observation = results?.[0];

  if (!observation) return;

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
  process.exitCode = agentObservationExitCode([observation]);
}

async function runAgentsStop(args: string[], json: boolean): Promise<void> {
  const [id, ...extra] = args;

  if (!id || extra.length > 0) throw new Error("Usage: devspace agents stop <id> [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  const record = presentAgentWorkflowResult(await client.stopAgent(id, scope), json);

  if (!record) return;
  const observation = presentAgentObservation(record);

  if (json) printJson(observation);
  else printAgentXml(formatAgentObservation(observation));
}

// The daemon protocol is request/response, so following a turn polls for events after the last seen seq.
const AGENT_EVENTS_FOLLOW_POLL_MS = 500;

async function runAgentsEvents(args: string[], json: boolean): Promise<void> {
  const parsed = parseAgentsEventsArgs(args);
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);
  const scope = resolveAgentCliWorkspaceContext(config);
  let turnId = parsed.turnId;
  let afterSeq = 0;

  for (;;) {
    const page = presentAgentWorkflowResult(await client.events(parsed.id, scope, { turnId, afterSeq }), json);

    if (!page) return;

    if (json && !parsed.follow) {
      printJson(page);

      return;
    }

    let completed = false;

    for (const event of page.events) {
      if (json) printJson(event);
      else printAgentXml(formatAgentTurnEvent(event));
      afterSeq = event.seq;
      completed ||= event.type === "turn_completed";
    }

    if (!parsed.follow || completed || page.status !== "running") return;
    // Stay on the turn being followed even if the agent is continued meanwhile.
    turnId = page.turnId;
    await new Promise<void>((resolve) => setTimeout(resolve, AGENT_EVENTS_FOLLOW_POLL_MS));
  }
}

interface AgentsEventsArgs {
  id: string;
  follow: boolean;
  turnId?: string;
}

function parseAgentsEventsArgs(args: string[]): AgentsEventsArgs {
  const usage = "Usage: devspace agents events <id> [--turn <turn-id>] [--follow] [--json]";
  const positional: string[] = [];
  let turnId: string | undefined;
  let follow = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--follow" || argument === "-f") {
      follow = true;
    } else if (argument === "--turn") {
      turnId = args[index + 1];
      index += 1;

      if (!turnId) throw new Error(usage);
    } else if (argument.startsWith("--turn=")) {
      turnId = argument.slice("--turn=".length) || undefined;

      if (!turnId) throw new Error(usage);
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}.`);
    } else {
      positional.push(argument);
    }
  }

  if (positional.length !== 1) throw new Error(usage);

  return { id: positional[0]!, follow, ...optionalFields(turnId ? { turnId } : undefined) };
}

interface AgentsWaitArgs {
  ids: string[];
  timeoutMs?: number;
}

function parseAgentsWaitArgs(args: string[]): AgentsWaitArgs {
  const ids: string[] = [];
  let timeoutMs: number | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--timeout") {
      timeoutMs = parseAgentWaitTimeout(args[index + 1]);
      index += 1;
      continue;
    }

    if (argument.startsWith("--timeout=")) {
      timeoutMs = parseAgentWaitTimeout(argument.slice("--timeout=".length));
      continue;
    }

    if (argument.startsWith("-")) throw new Error(`Unknown option: ${argument}.`);
    ids.push(argument);
  }

  if (ids.length === 0) {
    throw new Error("Usage: devspace agents wait <id>... [--timeout <seconds>] [--json]");
  }

  return { ids, ...optionalFields(timeoutMs === undefined ? undefined : { timeoutMs }) };
}

function runAgentsSkill(args: string[]): void {
  const usage = `Usage: devspace agents skill [--install <${AGENT_SKILL_INSTALL_TARGETS.join("|")}> [--project]]`;
  let target: string | undefined;
  let project = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;

    if (argument === "--project") project = true;
    else if (argument === "--install") target = args[++index];
    else if (argument.startsWith("--install=")) target = argument.slice("--install=".length);
    else throw new Error(usage);
  }

  if (target === undefined) {
    if (project) throw new Error(usage);
    process.stdout.write(renderAgentsSkill());

    return;
  }

  const installTarget = AGENT_SKILL_INSTALL_TARGETS.find((candidate) => candidate === target);

  if (!installTarget) throw new Error(usage);
  console.log(`Installed ${installAgentsSkill(installTarget, { project })}`);
}

async function runAgentsDaemon(args: string[], json: boolean): Promise<void> {
  const [subcommand, ...extra] = args;

  if (extra.length > 0) throw new Error("Usage: devspace agents daemon <status|stop|logs> [--json]");
  const config = loadAgentConfig();
  const client = createLocalAgentClient(config);

  switch (subcommand) {
    case "status": {
      const status = presentAgentResult(await client.status(), json);

      if (!status) return;
      printJson(status);

      return;
    }

    case "stop": {
      const status = presentAgentResult(await client.stop(), json);

      if (!status) return;

      if (json) printJson(status);
      else console.log("Local agent daemon stop requested.");

      return;
    }

    case "logs": {
      const logs = presentAgentResult(await client.logs(), json);

      if (logs === undefined) return;

      if (json) printJson({ logs });
      else console.log(logs || "No local agent daemon logs found.");

      return;
    }

    default:
      throw new Error("Usage: devspace agents daemon <status|stop|logs>");
  }
}

function extractJsonOption(args: string[]) {
  const commandArgs: string[] = [];
  let json = false;
  let optionsEnded = false;

  for (const argument of args) {
    if (!optionsEnded && argument === "--") {
      optionsEnded = true;
      commandArgs.push(argument);
      continue;
    }

    if (!optionsEnded && argument === "--json") {
      json = true;
      continue;
    }

    commandArgs.push(argument);
  }

  return { args: commandArgs, json };
}

function presentAgentResult<T, E extends LocalAgentError>(
  result: BetterResult<T, E>,
  json: boolean,
): T | undefined {
  if (result.isOk()) return result.value;

  if (json) {
    printJson({ error: toAgentErrorPayload(result.error) });
    process.exitCode = 1;

    return undefined;
  }

  throw new Error(result.error.message);
}

function presentAgentWorkflowResult<T, E extends LocalAgentError>(
  result: BetterResult<T, E>,
  json: boolean,
): T | undefined {
  if (result.isOk()) return result.value;
  const error = toAgentErrorPayload(result.error);

  if (json) printJson({ error });
  else console.error(formatAgentCommandError(error));
  process.exitCode = 1;

  return undefined;
}

async function runAgentWorkflowCommand(json: boolean, command: () => Promise<void>): Promise<void> {
  try {
    await command();
  } catch (error) {
    writeAgentWorkflowError(error instanceof Error ? error.message : String(error), json);
  }
}

function writeAgentWorkflowError(message: string, json: boolean): void {
  const error = { code: "AGENT_COMMAND_ERROR", message, retryable: false };

  if (json) printJson({ error });
  else console.error(formatAgentCommandError(error));
  process.exitCode = 1;
}

function printAgentXml(fragment: string): void {
  if (fragment) console.log(fragment);
}

function printJson(value: WireInput): void {
  console.log(JSON.stringify(value));
}

function printAgentsHelp(): void {
  console.log(
    [
      "DevSpace agents",
      "",
      "Usage:",
      "  devspace agents ls [--json]",
      "  devspace agents run <profile-or-provider> [options] [--worktree [--branch <name>]] [--json] <prompt>",
      "  devspace agents continue <id> [options] [--json] <prompt>",
      "  devspace agents show <id> [--json]",
      "  devspace agents wait <id>... [--timeout <seconds>] [--json]",
      "  devspace agents stop <id> [--json]",
      "  devspace agents events <id> [--turn <turn-id>] [--follow] [--json]",
      "  devspace agents targets [--json]",
      "  devspace agents models [provider] [--json]",
      "  devspace agents skill [--install <claude-code|codex|cursor|opencode|agents> [--project]]",
      "  devspace agents daemon <status|stop|logs> [--json]",
      "",
      "Options for run and continue:",
      "  --model <model>  --effort <level>",
      "  --write-mode <read_only|allowed|full_access>   default: allowed",
      "  --wait [--timeout <seconds>]                   exit 0 completed, 2 failed, 3 stopped, 4 timed out",
      "  --request-id <key>                             run only: a retry with the same key returns the same agent",
    ].join("\n"),
  );
}

function printVersion(): void {
  // SAFETY: The surrounding checks or construction already match this type.
  const packageJson = require("../package.json") as { version?: unknown };

  if (!isJsonString(packageJson.version)) {
    throw new Error("Unable to read DevSpace package version.");
  }

  console.log(packageJson.version);
}

function normalizeOptionalPublicBaseUrl(value: string): string | null {
  const trimmed = value.trim();

  if (!trimmed || trimmed === "null" || trimmed === "none") return null;

  return normalizePublicBaseUrl(trimmed);
}

function normalizePublicBaseUrl(value: string): string {
  const trimmed = value.trim();
  const parsed = new URL(trimmed);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");

  return parsed.toString().replace(/\/$/, "");
}

type TextPromptOptions = Omit<Parameters<typeof prompts.text>[0], "validate"> & {
  defaultValue: string;
  validate?: (value: string | undefined) => string | Error | undefined;
};

async function textPrompt(options: TextPromptOptions): Promise<string> {
  const result = await prompts.text({
    ...options,
    validate: (value) => options.validate?.(value?.trim() ? value : options.defaultValue),
  });

  if (prompts.isCancel(result)) throw new SetupCancelledError();
  const value = String(result).trim();

  return value || options.defaultValue;
}

function validateRequiredPublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";

  if (!trimmed) return "Enter the public URL from your tunnel or reverse proxy.";

  const invalid = validatePublicBaseUrl(trimmed);

  if (invalid) return invalid;

  // Check the parsed path, since the query and fragment are dropped when the URL is saved.
  return new URL(trimmed).pathname.replace(/\/+$/, "").endsWith("/mcp")
    ? "Enter the base URL only, without /mcp."
    : undefined;
}

function validatePublicBaseUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);

    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? undefined
      : "Use an http or https URL.";
  } catch {
    return "Enter a valid URL, for example https://your-tunnel-host.example.com.";
  }
}

function assertSupportedNode(): void {
  if (satisfies(process.versions.node, SUPPORTED_NODE_RANGE)) return;

  throw new Error(
    [
      `DevSpace requires Node ${SUPPORTED_NODE_RANGE}.`,
      `Current Node: ${process.version}`,
      "",
      "Install Node 22 LTS or use a version manager such as nvm, fnm, or mise.",
    ].join("\n"),
  );
}

function nodeVersionStatus(): string {
  return satisfies(process.versions.node, SUPPORTED_NODE_RANGE)
    ? `supported ${SUPPORTED_NODE_RANGE}`
    : `unsupported, requires ${SUPPORTED_NODE_RANGE}`;
}

class SetupCancelledError extends Error {}

async function checkSqlite(): Promise<string> {
  try {
    const { openSqlite } = await import("./db/sqlite.js");
    const db = openSqlite(":memory:");
    // SAFETY: sqlite_version() always returns one text column.
    const { version } = db.prepare("select sqlite_version() as version").get() as { version: string };
    db.close();

    return `ok (node:sqlite ${version})`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkGitAvailable(): string {
  try {
    // SAFETY: The surrounding checks or construction already match this type.
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");

    return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return `unavailable (${message})`;
  }
}

function checkBashShell(): string {
  try {
    const { shell, args } = getShellConfig();

    return `${shell} ${args.join(" ")}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return `unavailable (${message})`;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
