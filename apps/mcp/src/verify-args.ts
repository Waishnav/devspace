import {
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  MAX_VERIFY_WAIT_SECONDS,
  VIRTUAL_SETUP_SKILL_PATH,
  type RepoSetupState,
} from "@devspace/core";

export const VERIFY_USAGE =
  'Usage: devspace status | devspace verify [target] [--cmd "<command>"] [--wait <seconds>] | devspace verify --resume <run_id> | devspace exec --resume <exec_id>';

// The whole bound by default: a runner often takes more than 20 seconds just to pick up the job.
const DEFAULT_WAIT_SECONDS = MAX_VERIFY_WAIT_SECONDS;

export type VerifyArgs =
  | { readonly kind: "run"; readonly target: string; readonly command?: string; readonly waitSeconds: number }
  | { readonly kind: "resume"; readonly runId: string; readonly waitSeconds: number }
  | { readonly kind: "invalid"; readonly message: string };

/** Parses the tokens after `devspace verify`. */
export function parseVerifyArgs(args: ReadonlyArray<string>): VerifyArgs {
  let target: string | undefined;
  let command: string | undefined;
  let runId: string | undefined;
  let waitSeconds = DEFAULT_WAIT_SECONDS;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const value = args[index + 1];

    if (arg === "--cmd" || arg === "--resume" || arg === "--wait") {
      if (value === undefined) {
        return { kind: "invalid", message: `${arg} needs a value.\n${VERIFY_USAGE}` };
      }

      index += 1;

      if (arg === "--cmd") {
        command = value;
      } else if (arg === "--resume") {
        runId = value;
      } else {
        const parsed = Number(value);

        if (!Number.isFinite(parsed) || parsed < 0) {
          return { kind: "invalid", message: `--wait takes a number of seconds.\n${VERIFY_USAGE}` };
        }

        waitSeconds = Math.min(MAX_VERIFY_WAIT_SECONDS, parsed);
      }

      continue;
    }

    if (arg.startsWith("-") || target !== undefined) {
      return { kind: "invalid", message: `Unexpected argument "${arg}".\n${VERIFY_USAGE}` };
    }

    target = arg;
  }

  if (runId !== undefined) {
    if (target !== undefined || command !== undefined) {
      return { kind: "invalid", message: `--resume takes only a run id.\n${VERIFY_USAGE}` };
    }

    return { kind: "resume", runId, waitSeconds };
  }

  if (command !== undefined) {
    if (command.trim().length === 0) {
      return { kind: "invalid", message: `--cmd needs a non-empty command.\n${VERIFY_USAGE}` };
    }

    if (target !== undefined) {
      return { kind: "invalid", message: `Pass a target or --cmd, not both.\n${VERIFY_USAGE}` };
    }
  }

  return { kind: "run", target: target ?? "all", command, waitSeconds };
}

/**
 * Why `devspace verify --cmd` may not run here, or null when it may: the workflow must declare a
 * `command` input and the repository setting must allow arbitrary commands in CI.
 */
export function verifyCommandRefusal(
  setupState: Pick<RepoSetupState, "hasDevspaceWorkflow" | "supportsVerifyCommand">,
  allowVerifyCommand: boolean,
  repo: string,
): string | null {
  if (!setupState.hasDevspaceWorkflow) {
    return `devspace verify --cmd needs ${DEVSPACE_VERIFY_WORKFLOW_PATH} with a \`command\` input, and ${repo} has none. Read ${VIRTUAL_SETUP_SKILL_PATH} to set it up, or run devspace verify [target].`;
  }

  // Workspaces opened before this field existed have no value: treat as unsupported.
  if (setupState.supportsVerifyCommand !== true) {
    return `${repo}'s ${DEVSPACE_VERIFY_WORKFLOW_PATH} declares no \`command\` input, so devspace verify --cmd cannot pass one. Run devspace verify [target], or update the workflow from ${VIRTUAL_SETUP_SKILL_PATH}.`;
  }

  if (!allowVerifyCommand) {
    return `Running commands with devspace verify --cmd is turned off for ${repo} in its DevSpace repository settings. Run devspace verify [target], or ask an organization owner to allow verify commands.`;
  }

  return null;
}
