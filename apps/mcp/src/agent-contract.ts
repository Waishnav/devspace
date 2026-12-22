import { DEVSPACE_VERIFY_WORKFLOW_PATH, HEAVY_BINARY_VERIFY_LINE, VIRTUAL_SETUP_SKILL_PATH, type ComputeMode } from "@devspace/core";
import { createDb, repoRunner } from "@devspace/db";
import { and, eq } from "drizzle-orm";
import { NOTHING_RAN_YET, codespacesEnabled, decideRoute, loadComputeSettings } from "./codespace-routing.ts";
import type { WorkerEnv } from "./env.ts";
import { repoKey } from "./repo-settings.ts";
import { logCostEvent } from "./telemetry.ts";
import { verifyCommandRefusal } from "./verify-args.ts";
import { getVerifyDailyQuota } from "./worker-commands.ts";

/**
 * The agent-facing contract (docs/v2-plan.md section 7, phase 3), an experiment: with
 * DEVSPACE_AGENT_CONTRACT=true the agent is told what its workspace can do; otherwise every
 * response is what it was before. Either way the user sets policy and DevSpace routes; this
 * changes only what the agent knows. `arm` labels telemetry so a report can split by it.
 */
export type ContractArm = "contract" | "baseline";

export function contractArm(env: Pick<WorkerEnv, "DEVSPACE_AGENT_CONTRACT">): ContractArm {
  return env.DEVSPACE_AGENT_CONTRACT === "true" ? "contract" : "baseline";
}

/**
 * Measured in this stack, not guessed: wake to runner connected across two live Codespace QA runs
 * (cold, a new Codespace: 60 to 75 s; warm, a stopped one: 30 to 45 s) and one verify run (#473's
 * live gate: 23 to 28 s).
 */
export const MEASURED = {
  newCodespaceSeconds: "60 to 75",
  stoppedCodespaceSeconds: "30 to 45",
  verifyRunSeconds: 25,
} as const;

/** The MCP `instructions`: how to work here, whatever the repository. */
export const CONTRACT_INSTRUCTIONS = [
  "DevSpace edits a GitHub repository in a remote workspace.",
  "- Reading, search, edits, git and gh are instant and free. Understand the code and plan with them first; never run a command just to look at a file.",
  "- Batch your edits, then run. A command that needs a Linux machine (tests, builds, installs, scripts) either wakes a machine the user pays for or uses a rate-limited CI run; open_workspace says which and what it costs.",
  '- Running a command means "I am iterating". `devspace verify` means "clean-room check before I open a pull request".',
  "- When something cannot run, the message says what is missing and gives a link: pass both to the user. Only the user can change how a repository runs commands.",
].join("\n");

export type CodespaceState = "running" | "stopped" | "none";

/** What decides the capability text: the same facts the routing and verify read. */
export interface WorkspaceComputeState {
  readonly computeMode: ComputeMode;
  /** CODESPACES_ENABLED and no kill switch. */
  readonly codespacesEnabled: boolean;
  readonly hasVerifyWorkflow: boolean;
  readonly supportsVerifyCommand: boolean;
  readonly allowVerifyCommand: boolean;
  readonly codespace: CodespaceState;
  readonly idleMinutes: number;
  readonly verifyRunsPerDay: number;
}

/** Where a machine command lands, and what `devspace verify` does. */
export interface Capabilities {
  readonly machineCommand: "codespace" | "verify_redirect" | "nowhere";
  readonly verify: "ci" | "none";
  readonly verifyCommand: boolean;
}

/** Derived from the server's own routing decision, so the text cannot promise another route. */
export function capabilities(state: WorkspaceComputeState): Capabilities {
  const route = decideRoute({
    owner: "edge",
    computeMode: state.computeMode,
    codespacesEnabled: state.codespacesEnabled,
    call: { kind: "bash", needsMachine: true },
  });

  return {
    machineCommand: route === "wake" ? "codespace" : state.hasVerifyWorkflow ? "verify_redirect" : "nowhere",
    verify: state.hasVerifyWorkflow ? "ci" : "none",
    verifyCommand: verifyCommandRefusal({ hasDevspaceWorkflow: state.hasVerifyWorkflow, supportsVerifyCommand: state.supportsVerifyCommand }, state.allowVerifyCommand, "") === null,
  };
}

export interface ContractLinks {
  /** Where the user changes a repository's compute mode. */
  readonly repoSettingsUrl: string;
}

export function contractLinks(env: Pick<WorkerEnv, "APP_URL">): ContractLinks {
  return { repoSettingsUrl: `${env.APP_URL.replace(/\/$/, "")}/repos` };
}

/** The user can switch this repository to Codespace mode (the server allows it and it is not on). */
function canEnableCodespace(state: WorkspaceComputeState, caps: Capabilities): boolean {
  return state.codespacesEnabled && caps.machineCommand !== "codespace";
}

function codespaceLine(state: WorkspaceComputeState): string {
  const wake =
    state.codespace === "running"
      ? "It is running now."
      : `The first one wakes it: about ${state.codespace === "stopped" ? MEASURED.stoppedCodespaceSeconds : MEASURED.newCodespaceSeconds} seconds; until it is up a command answers "${NOTHING_RAN_YET}": run the same command again.`;

  return `- Commands that need a Linux machine run in the user's Codespace for this repository, billed to their GitHub account. ${wake} It stops after ${state.idleMinutes} idle minutes.`;
}

function verifyLine(state: WorkspaceComputeState, caps: Capabilities): string {
  const cmd = caps.verifyCommand ? ', or `devspace verify --cmd "<command>"` for one command' : " (`--cmd` is not available for this repository)";

  return `\`devspace verify [target]\`${cmd}. Each run takes about ${MEASURED.verifyRunSeconds} seconds and the organization has ${state.verifyRunsPerDay} a day`;
}

/** The capability block `open_workspace` shows: one row of the table in docs/v2-plan.md section 7. */
export function describeCapabilities(state: WorkspaceComputeState, links: ContractLinks): string {
  const caps = capabilities(state);
  const lines = ["What this workspace can do:"];

  if (caps.machineCommand === "codespace") {
    lines.push(codespaceLine(state));
    lines.push(
      caps.verify === "ci"
        ? `- Before you open a pull request, check on a clean copy in CI with ${verifyLine(state, caps)}. Not for iterating.`
        : `- No CI workflow, so \`devspace verify\` cannot check your work: run the tests here before you open a pull request.`,
    );
  } else if (caps.machineCommand === "verify_redirect") {
    lines.push(`- No Linux machine here: tests, builds and other machine commands are refused. Run them in CI with ${verifyLine(state, caps)}, so batch your edits first.`);
  } else {
    lines.push("- No Linux machine and no CI workflow: tests, builds and other machine commands cannot run. Tell the user before you rely on them.");
  }

  lines.push(...wayForward(state, caps, links));

  return lines.join("\n");
}

function wayForward(state: WorkspaceComputeState, caps: Capabilities, links: ContractLinks): string[] {
  const codespace = canEnableCodespace(state, caps) ? `the user can turn on Codespace mode at ${links.repoSettingsUrl}` : null;
  const ci = caps.verify === "none" ? `you can add ${DEVSPACE_VERIFY_WORKFLOW_PATH} by following ${VIRTUAL_SETUP_SKILL_PATH} if the user agrees` : null;

  if (caps.machineCommand === "codespace") {
    // CI is optional here: commands already run.
    return [];
  }

  const options = [codespace, ci].filter((option): option is string => option !== null);

  return options.length === 0 ? [] : [`- To run commands, ${options.join(", or ")}.`];
}

/**
 * The wall: appended when a call hits something the repository's mode cannot do, naming what is
 * missing and the way forward. Null when nothing is missing for that call.
 */
export function wallFor(state: WorkspaceComputeState, links: ContractLinks, hit: "machine_command" | "verify"): string | null {
  const caps = capabilities(state);

  if (hit === "machine_command" && caps.machineCommand === "codespace") {
    return null;
  }

  if (hit === "verify" && caps.verify === "ci") {
    return null;
  }

  const missing =
    caps.machineCommand === "verify_redirect"
      ? "This repository has no Linux machine for commands, only CI (devspace verify)."
      : caps.machineCommand === "codespace"
        ? "This repository has no CI workflow for devspace verify; commands run in its Codespace instead."
        : "This repository has no Linux machine and no CI workflow, so this cannot run anywhere.";

  const forward = wayForward(state, caps, links);

  return [`[devspace] ${missing}`, ...forward.map((line) => line.replace(/^- /, ""))].join(" ");
}

/**
 * A refused machine command's output as the contract arm shows it: where the repository has no CI
 * workflow, the redirect's "Verify in CI instead" line is dropped, because the wall that follows
 * says there is nothing to verify with. Everything else the command printed is kept.
 */
export function withoutFalseRedirect(text: string, state: WorkspaceComputeState): string {
  if (capabilities(state).verify === "ci") {
    return text;
  }

  return text
    .split("\n")
    .filter((line) => line !== HEAVY_BINARY_VERIFY_LINE)
    .join("\n");
}

export interface ComputeStateInput {
  readonly organizationId: string;
  readonly userId: string;
  readonly repo: string;
  readonly hasVerifyWorkflow: boolean;
  readonly supportsVerifyCommand: boolean;
}

/** Reads the facts behind the capability text: settings, the server flag and the D1 runner mirror. */
export async function loadComputeState(env: WorkerEnv, input: ComputeStateInput): Promise<WorkspaceComputeState> {
  const settings = await loadComputeSettings(env, input.organizationId, input.repo);
  const enabled = codespacesEnabled(env);
  let codespace: CodespaceState = "none";

  if (enabled && settings.computeMode === "codespace") {
    try {
      const rows = await createDb(env.DB)
        .select({ state: repoRunner.state })
        .from(repoRunner)
        .where(and(eq(repoRunner.organizationId, input.organizationId), eq(repoRunner.userId, input.userId), eq(repoRunner.repoFullName, repoKey(input.repo))))
        .limit(1);

      const state = rows[0]?.state;
      // A Codespace already starting wakes sooner than a stopped one; promise no better than that.
      codespace = state === "running" ? "running" : state === "stopped" || state === "starting" ? "stopped" : "none";
    } catch (err) {
      logCostEvent({ event: "contract.runner_lookup_failed", organizationId: input.organizationId, origin: "mcp", error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    computeMode: settings.computeMode,
    codespacesEnabled: enabled,
    hasVerifyWorkflow: input.hasVerifyWorkflow,
    supportsVerifyCommand: input.supportsVerifyCommand,
    allowVerifyCommand: settings.allowVerifyCommand,
    codespace,
    idleMinutes: settings.codespaceIdleMinutes,
    verifyRunsPerDay: getVerifyDailyQuota(env),
  };
}
