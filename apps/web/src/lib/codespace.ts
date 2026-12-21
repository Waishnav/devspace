import type { CodespaceMachine, RepoComputeConfig } from "@devspace/core";

/** What the card shows. `error`: DevSpace could not read the Codespace's state. */
export type CodespacePhase = "not_created" | "starting" | "running" | "stopped" | "error";

export type CodespaceAction = "start" | "stop" | "rebuild" | "delete";

/** The Codespace part of GET /api/repos/:owner/:name/codespace. */
export interface CodespaceStatus {
  readonly state: string;
  readonly codespaceName: string | null;
  readonly githubUrl: string | null;
  readonly machine?: string;
  readonly lastActiveAt?: string | null;
  readonly secondsUsedToday: number;
  readonly connected: boolean;
  /** Epoch milliseconds when DevSpace's idle timer stops it; null when no timer is set. */
  readonly idleStopAt?: number | null;
  readonly workspaces: ReadonlyArray<{ readonly workspaceId: string; readonly status: string }>;
}

export const CODESPACE_MACHINE_LABELS: Record<CodespaceMachine, string> = {
  basicLinux32gb: "2-core",
  standardLinux32gb: "4-core",
  premiumLinux: "8-core",
};

/** Maps the mirrored state to a phase; a state this dashboard does not know is shown as an error, never guessed. */
export function codespacePhase(status: CodespaceStatus | undefined, failed: boolean): CodespacePhase | null {
  if (failed) {
    return "error";
  }

  if (!status) {
    return null;
  }

  switch (status.state) {
    case "not_created":
    case "deleted":
      return "not_created";
    case "starting":
    case "running":
    case "stopped":
      return status.state;
    default:
      return "error";
  }
}

/**
 * The outcome buttons each phase offers. Nothing to stop or delete before one exists; no start
 * while one is starting or running; nothing at all while its state is unknown, since a
 * destructive action should never be taken on a Codespace the user cannot see. Once today's cap
 * is reached neither start nor rebuild is offered: the server refuses the start, and a rebuild
 * would delete the Codespace before its new start is refused.
 */
export function offeredActions(phase: CodespacePhase, capReached: boolean): ReadonlyArray<CodespaceAction> {
  const actions = actionsFor(phase);

  return capReached ? actions.filter((action) => action !== "start" && action !== "rebuild") : actions;
}

function actionsFor(phase: CodespacePhase): ReadonlyArray<CodespaceAction> {
  switch (phase) {
    case "not_created":
      return ["start"];
    case "starting":
      return ["stop", "delete"];
    case "running":
      return ["stop", "rebuild", "delete"];
    case "stopped":
      return ["start", "rebuild", "delete"];
    case "error":
      return [];
  }
}

export function actionLabel(action: CodespaceAction, phase: CodespacePhase): string {
  switch (action) {
    case "start":
      return phase === "not_created" ? "Warm up" : "Start";
    case "stop":
      return "Stop";
    case "rebuild":
      return "Rebuild";
    case "delete":
      return "Delete";
  }
}

export function isDestructive(action: CodespaceAction): boolean {
  return action === "rebuild" || action === "delete";
}

export const STATUS_POLL_MS = 5000;

/** Slack after the idle deadline, so the one look after it sees the stop the timer made. */
export const IDLE_DEADLINE_GRACE_MS = 15_000;

/** The status route omits `idleStopAt` before a Codespace exists and sends null while no timer is set. */
export function hasIdleTimer(idleStopAt: number | null | undefined): idleStopAt is number {
  return idleStopAt !== null && idleStopAt !== undefined;
}

/**
 * When to read the status again. A starting Codespace is polled until it settles. A running one
 * changes on its own only at its idle deadline, so it is read once just after that; every other
 * phase is settled until someone acts, and is not read again.
 */
export function statusPollInterval(phase: CodespacePhase | null, idleStopAt: number | null | undefined, nowMs: number): number | false {
  if (phase === "starting") {
    return STATUS_POLL_MS;
  }

  if (phase === "running" && hasIdleTimer(idleStopAt)) {
    return Math.max(STATUS_POLL_MS, idleStopAt - nowMs + IDLE_DEADLINE_GRACE_MS);
  }

  return false;
}

function formatHours(hours: number): string {
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

/** "2-core, stops after 5 min idle, deleted after 7 days stopped, 8 h/day cap". */
export function policyLine(settings: RepoComputeConfig): string {
  const days = settings.codespaceRetentionDays;

  return [
    CODESPACE_MACHINE_LABELS[settings.codespaceMachine],
    `stops after ${settings.codespaceIdleMinutes} min idle`,
    `deleted after ${days} ${days === 1 ? "day" : "days"} stopped`,
    `${formatHours(settings.codespaceDailyHoursCap)}/day cap`,
  ].join(", ");
}

export function formatDuration(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) {
    return `${rest} min`;
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/**
 * Time used today against the daily cap. The used figure is clamped to the cap so it never reads
 * past it; reaching the cap is said in words instead, since no new start is allowed past it.
 */
export interface UsageLine {
  readonly text: string;
  readonly capReached: boolean;
}

export function usageLine(secondsUsedToday: number, dailyHoursCap: number, nowMs: number): UsageLine {
  const capSeconds = dailyHoursCap * 3600;
  const capReached = secondsUsedToday >= capSeconds;
  const used = formatDuration(Math.min(secondsUsedToday, capSeconds));
  const resetIn = formatDuration(Math.ceil((capResetAt(nowMs) - nowMs) / 1000));

  return {
    text: capReached
      ? `${used} of ${formatHours(dailyHoursCap)} used today: cap reached, it can start again at 00:00 UTC (in ${resetIn})`
      : `${used} of ${formatHours(dailyHoursCap)} used today`,
    capReached,
  };
}

/** The next 00:00 UTC: RepoRunnerDO counts Codespace time per UTC day. */
export function capResetAt(nowMs: number): number {
  const day = new Date(nowMs);

  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** "auto-stops in 4 min" from the idle timer, or the policy when no timer is set. */
export function autoStopText(idleStopAt: number | null | undefined, idleMinutes: number, nowMs: number): string {
  if (!hasIdleTimer(idleStopAt)) {
    return `stops after ${idleMinutes} min idle`;
  }

  const minutes = Math.ceil((idleStopAt - nowMs) / 60_000);

  return minutes <= 0 ? "stopping now" : `auto-stops in ${minutes} min if idle`;
}

export function relativeTime(iso: string, nowMs: number): string {
  const seconds = Math.round((nowMs - Date.parse(iso)) / 1000);

  if (!Number.isFinite(seconds)) {
    return "at an unknown time";
  }

  if (seconds < 60) {
    return "just now";
  }

  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} min ago`;
  }

  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)} h ago`;
  }

  return new Date(iso).toLocaleString();
}
