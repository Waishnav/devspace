export type TelemetryOrigin = "request" | "mcp" | "alarm" | "rpc";

export interface CostTelemetryEvent {
  readonly event: string;
  readonly operationId?: string;
  readonly objectId?: string;
  readonly organizationId?: string;
  readonly origin: TelemetryOrigin;
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  readonly databaseSize?: number;
  readonly dirtyFiles?: number;
  readonly filesHydrated?: number;
  readonly externalCalls?: number;
  readonly elapsedMs?: number;
  readonly nextAlarmAt?: string | null;
  readonly terminalReason?: string;
  readonly error?: string;
}

export function logCostEvent(payload: CostTelemetryEvent): void {
  const record = {
    timestamp: new Date().toISOString(),
    ...payload,
  };

  if (payload.error) {
    console.error(JSON.stringify(record));

    return;
  }

  console.log(JSON.stringify(record));
}

/**
 * Routing telemetry: what each MCP tool call needed, judged per workspace by
 * `pnpm telemetry:report`. Events are JSON lines on the Worker log, like cost
 * events, and never carry tokens, file contents or full command lines: only the
 * documented fields below, whose values are fixed labels, ids and binary names.
 */
export type ToolCallClass = "edge" | "machine_needed" | "unsupported" | "verify";

export type UnsupportedFamily = "git" | "gh" | "rg";

/** Something a bash call ran into, reported by whoever served it (the DO or the Worker). */
export type CallSignal =
  | { readonly kind: "machine_needed"; readonly binary: string }
  | { readonly kind: "unsupported"; readonly family: UnsupportedFamily; readonly form: string }
  | { readonly kind: "verify" }
  | { readonly kind: "pull_request" };

export type RoutingEvent =
  | {
      readonly event: "tool.call";
      readonly organizationId: string;
      readonly workspaceId?: string;
      readonly tool: string;
      readonly class: ToolCallClass;
      /** For `machine_needed`: the heavy binary, e.g. `pnpm`. */
      readonly binary?: string;
      /** For `unsupported`: the command family and the refused form, e.g. `git` and `git show <ref>:<path>`. */
      readonly family?: UnsupportedFamily;
      readonly form?: string;
      readonly isError: boolean;
      readonly elapsedMs: number;
      /** Who served it: the Edge VFS (Worker or WorkspaceDO) or the Codespace. */
      readonly servedBy?: "edge" | "codespace" | undefined;
      /** The (user, repository) runner's id when the workspace is in Codespace mode (see MachineEvent). */
      readonly runner?: string | undefined;
      /** True when the reply only said the machine is coming up: nothing ran (counted as waiting). */
      readonly waitingForMachine?: boolean | undefined;
      /** Which arm of the agent-facing contract experiment served it (src/agent-contract.ts). */
      readonly arm: "contract" | "baseline";
    }
  | {
      readonly event: "verify.started";
      readonly organizationId: string;
      readonly workspaceId: string;
      readonly target: string;
    }
  | {
      readonly event: "verify.finished";
      readonly organizationId: string;
      readonly workspaceId: string;
      readonly status: string;
      readonly resumed: boolean;
      readonly elapsedMs: number;
    }
  | {
      readonly event: "workspace.pull_request";
      readonly organizationId: string;
      readonly workspaceId: string;
    };

/** What a non-label value is recorded as. */
export const OTHER_LABEL = "<other>";

const PLAIN_LABEL = /^[A-Za-z0-9._-]{1,32}$/;

/**
 * A caller-chosen name (a binary, a verify target) as a telemetry label: kept only
 * when it is a plain identifier, otherwise the fixed placeholder, so free text
 * never reaches an event.
 */
export function toLabel(text: string): string {
  return PLAIN_LABEL.test(text) ? text : OTHER_LABEL;
}

export function logRoutingEvent(payload: RoutingEvent): void {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), origin: "mcp", ...payload }));
}

export interface CallClassification {
  readonly class: ToolCallClass;
  readonly binary?: string;
  readonly family?: UnsupportedFamily;
  readonly form?: string;
}

/**
 * One class per call. A call that needed a machine is `machine_needed` whatever
 * else it did, then `unsupported`, then `verify`; everything else was served by
 * the Edge VFS. The first signal of the winning kind supplies the detail.
 */
export function classifyCall(signals: ReadonlyArray<CallSignal>): CallClassification {
  for (const signal of signals) {
    if (signal.kind === "machine_needed") {
      return { class: "machine_needed", binary: signal.binary };
    }
  }

  for (const signal of signals) {
    if (signal.kind === "unsupported") {
      return { class: "unsupported", family: signal.family, form: signal.form };
    }
  }

  return { class: signals.some((signal) => signal.kind === "verify") ? "verify" : "edge" };
}

/**
 * Machine lifecycle, from RepoRunnerDO: what `pnpm telemetry:report` needs for machine-on
 * share. `runner` is the RepoRunnerDO's object id (one per user and repository); tool calls on a
 * workspace in Codespace mode carry the same id, so the report can line the two up.
 *
 * - `machine.on`: DevSpace asked GitHub to create or start the Codespace (billing starts then).
 * - `machine.runner_connected`: the runner inside it said hello; `elapsedMs` since `machine.on`.
 * - `machine.off`: DevSpace confirmed a stop or delete, or found the Codespace already stopped
 *   (`reason: "observed_stopped"`; then `at` is when the runner was last seen, not when it was found).
 */
export type MachineEvent =
  | { readonly event: "machine.on"; readonly runner: string; readonly reason: "created" | "started" | "adopted" }
  | { readonly event: "machine.runner_connected"; readonly runner: string; readonly elapsedMs: number | null }
  | { readonly event: "machine.off"; readonly runner: string; readonly reason: "stopped" | "deleted" | "observed_stopped"; readonly at?: string };

export function logMachineEvent(payload: MachineEvent): void {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), origin: "rpc", ...payload }));
}
