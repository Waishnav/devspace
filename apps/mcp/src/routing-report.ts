/**
 * The routing report: how much of each workspace's work the Edge VFS served
 * before a machine was needed. This is the query the agent-facing experiment is
 * judged by, so its definitions are fixed here:
 *
 * - Input: JSON lines emitted by `logRoutingEvent` (see telemetry.ts). Any other
 *   line, including other JSON log lines, is ignored.
 * - Workspace: tool calls are grouped by `workspaceId`; calls without one
 *   (`list_repos`, refused opens) count only in the overall class totals.
 * - Order and time: a call's time is its event `timestamp` (emitted when the
 *   call finishes). Calls are ordered by time, ties in input order.
 * - Active time: the sum of gaps between consecutive calls of a workspace, where
 *   a gap over 5 minutes counts as idle (0), the same rule as section 1 of
 *   docs/v2-plan.md.
 * - Calls before the first machine: the number of calls before the first
 *   `machine_needed` call. Share of active time before it: active time up to that
 *   call divided by the workspace's whole active time. Workspaces that never
 *   needed a machine are counted separately and left out of both medians, as are
 *   share values for workspaces with no active time.
 * - Verify runs: `verify.started` events. Ended in a pull request: at least one
 *   `workspace.pull_request` event (a successful `gh pr create`).
 * - Waiting for the machine: a tool call whose reply only said the Codespace was coming up
 *   (`waitingForMachine`, nothing ran) is not a call: it is left out of every count, its
 *   duration is summed as wait time, and it still marks activity and the first moment a
 *   machine was needed.
 * - Machine-on share of active time: for each workspace, the part of its active
 *   time (the same gaps as above) during which its repository's Codespace was on,
 *   divided by its active time. A machine is on from `machine.on` to the next
 *   `machine.off` of the same `runner` (its `at` when present, else its time); one
 *   still on at the end of the log counts as on until the log's last event. A
 *   workspace belongs to the runner named on any of its tool calls; one that never
 *   names a runner (`ci` mode) had no machine, so it adds active time and no
 *   machine-on time. Overall: the sum of machine-on active time over the sum of
 *   active time; null when there is no active time.
 * - Arm: the agent-facing contract arm (`contract` or `baseline`) named on a
 *   workspace's tool calls; calls logged before the field existed count as
 *   `baseline`. `byArm` repeats the headline medians and machine-on share for
 *   the workspaces of each arm, so the experiment's two arms can be compared.
 *
 * Erasable TypeScript only: the CLI (`pnpm telemetry:report`) runs it with Node.
 */


import { z } from "zod";

export const IDLE_GAP_MS = 5 * 60 * 1000;

const ARMS = ["baseline", "contract"] as const;

export type Arm = (typeof ARMS)[number];

const CLASSES = ["edge", "machine_needed", "unsupported", "verify"] as const;

type CallClass = (typeof CLASSES)[number];

export type ReportEvent =
  | {
      readonly event: "tool.call";
      readonly at: number;
      readonly workspaceId: string | undefined;
      readonly class: CallClass;
      readonly binary: string | undefined;
      readonly form: string | undefined;
      readonly runner: string | undefined;
      /** The reply only said the machine was coming up; nothing ran. */
      readonly waiting: boolean;
      readonly elapsedMs: number;
      readonly arm: Arm;
    }
  | { readonly event: "verify.started"; readonly at: number; readonly workspaceId: string }
  | { readonly event: "verify.finished"; readonly at: number; readonly workspaceId: string; readonly status: string }
  | { readonly event: "workspace.pull_request"; readonly at: number; readonly workspaceId: string }
  | { readonly event: "machine.on" | "machine.off"; readonly at: number; readonly runner: string };

const Timestamp = z.string().transform((value, ctx) => {
  const at = Date.parse(value);

  if (!Number.isFinite(at)) {
    ctx.addIssue({ code: "custom", message: "invalid timestamp" });

    return z.NEVER;
  }

  return at;
});

const Label = z
  .string()
  .optional()
  .transform((value) => (value === "" ? undefined : value));

const RoutingLine = z.union([
  z.object({
    timestamp: Timestamp,
    event: z.literal("tool.call"),
    workspaceId: Label,
    class: z.enum(CLASSES),
    binary: Label,
    form: Label,
    runner: Label,
    waitingForMachine: z.boolean().optional(),
    elapsedMs: z.number().optional(),
    arm: z.enum(ARMS).default("baseline"),
  }),
  z.object({
    timestamp: Timestamp,
    event: z.enum(["verify.started", "workspace.pull_request"]),
    workspaceId: z.string().min(1),
  }),
  z.object({
    timestamp: Timestamp,
    event: z.literal("verify.finished"),
    workspaceId: z.string().min(1),
    status: Label,
  }),
  z.object({ timestamp: Timestamp, event: z.literal("machine.on"), runner: z.string().min(1) }),
  z.object({ timestamp: Timestamp, event: z.literal("machine.off"), runner: z.string().min(1), at: Timestamp.optional() }),
]);

function parseJson(text: string): z.ZodSafeParseResult<z.infer<typeof RoutingLine>> | undefined {
  try {
    return RoutingLine.safeParse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Reads one log line; anything that is not a routing event yields undefined. */
export function parseReportEvent(line: string): ReportEvent | undefined {
  const start = line.indexOf("{");
  const parsed = start === -1 ? undefined : parseJson(line.slice(start));

  if (!parsed?.success) {
    return undefined;
  }

  const record = parsed.data;
  const at = record.timestamp;

  switch (record.event) {
    case "tool.call":
      return {
        event: "tool.call",
        at,
        workspaceId: record.workspaceId,
        class: record.class,
        binary: record.binary,
        form: record.form,
        runner: record.runner,
        waiting: record.waitingForMachine === true,
        elapsedMs: record.elapsedMs ?? 0,
        arm: record.arm,
      };
    case "verify.started":
    case "workspace.pull_request":
      return { event: record.event, at, workspaceId: record.workspaceId };
    case "verify.finished":
      return { event: "verify.finished", at, workspaceId: record.workspaceId, status: record.status ?? "unknown" };
    case "machine.on":
      return { event: "machine.on", at, runner: record.runner };
    case "machine.off":
      // A stop found after the fact carries when the machine was last seen running.
      return { event: "machine.off", at: "at" in record && record.at !== undefined ? Math.min(record.at, at) : at, runner: record.runner };
  }
}

export function parseReportEvents(text: string): ReportEvent[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const parsed = parseReportEvent(line);

    return parsed ? [parsed] : [];
  });
}

export interface WorkspaceRouting {
  readonly workspaceId: string;
  readonly arm: Arm;
  readonly calls: number;
  readonly byClass: Readonly<Record<CallClass, number>>;
  /** null when the workspace never needed a machine. */
  readonly callsBeforeFirstMachine: number | null;
  readonly activeMs: number;
  /** null when the workspace never needed a machine or had no active time. */
  readonly activeShareBeforeFirstMachine: number | null;
  readonly verifyRuns: number;
  readonly endedInPullRequest: boolean;
  /** The runner (user, repository) its calls named; null in `ci` mode. */
  readonly runner: string | null;
  /** Time its calls spent waiting for the machine to come up (replies where nothing ran). */
  readonly machineWaitMs: number;
  /** Active time while its Codespace was on. */
  readonly machineOnActiveMs: number;
  /** null when the workspace had no active time. */
  readonly machineOnShare: number | null;
}

export interface ArmSummary {
  readonly workspaces: number;
  readonly workspacesNeedingMachine: number;
  readonly medianCallsBeforeFirstMachine: number | null;
  readonly medianActiveShareBeforeFirstMachine: number | null;
  readonly verifyRuns: number;
  /** null when no workspace of the arm had active time. */
  readonly machineOnShare: number | null;
}

export interface RoutingReport {
  readonly workspaces: ReadonlyArray<WorkspaceRouting>;
  readonly overall: {
    readonly calls: number;
    readonly byClass: Readonly<Record<CallClass, number>>;
    readonly workspacesNeedingMachine: number;
    readonly workspacesNeverNeedingMachine: number;
    readonly medianCallsBeforeFirstMachine: number | null;
    readonly medianActiveShareBeforeFirstMachine: number | null;
    readonly topMachineBinaries: ReadonlyArray<readonly [string, number]>;
    readonly topUnsupportedForms: ReadonlyArray<readonly [string, number]>;
    readonly verifyRuns: number;
    readonly verifyOutcomes: ReadonlyArray<readonly [string, number]>;
    readonly workspacesEndedInPullRequest: number;
    /** null when no workspace had active time. */
    readonly machineOnShare: number | null;
    readonly machineOnMs: number;
    readonly machineWaitMs: number;
    readonly byArm: Readonly<Record<Arm, ArmSummary>>;
  };
}

function emptyClassCounts(): Record<CallClass, number> {
  return { edge: 0, machine_needed: 0, unsupported: 0, verify: 0 };
}

export function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function tally(keys: ReadonlyArray<string>, limit: number): Array<readonly [string, number]> {
  const counts = new Map<string, number>();

  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit);
}

/** Active time over a time-ordered list of call times, counting gaps over IDLE_GAP_MS as idle. */
function activeMs(times: ReadonlyArray<number>): number {
  let total = 0;

  for (let index = 1; index < times.length; index += 1) {
    const gap = (times[index] ?? 0) - (times[index - 1] ?? 0);
    total += gap <= IDLE_GAP_MS ? gap : 0;
  }

  return total;
}

type Interval = readonly [number, number];

/** Machine-on intervals per runner. */
function machineIntervals(ordered: ReadonlyArray<ReportEvent>, endOfLog: number): Map<string, Interval[]> {
  const open = new Map<string, number>();
  const intervals = new Map<string, Interval[]>();

  const close = (runner: string, end: number) => {
    const start = open.get(runner);

    if (start !== undefined) {
      open.delete(runner);
      intervals.set(runner, [...(intervals.get(runner) ?? []), [start, Math.max(start, end)]]);
    }
  };

  for (const event of ordered) {
    if (event.event === "machine.on" && !open.has(event.runner)) {
      open.set(event.runner, event.at);
    } else if (event.event === "machine.off") {
      close(event.runner, event.at);
    }
  }

  for (const runner of open.keys()) {
    close(runner, endOfLog);
  }

  return intervals;
}

/** Active intervals: consecutive calls at most IDLE_GAP_MS apart. */
function activeIntervals(times: ReadonlyArray<number>): Interval[] {
  const intervals: Interval[] = [];

  for (let index = 1; index < times.length; index += 1) {
    const from = times[index - 1] ?? 0;
    const to = times[index] ?? 0;

    if (to - from <= IDLE_GAP_MS) {
      intervals.push([from, to]);
    }
  }

  return intervals;
}

function overlapMs(left: ReadonlyArray<Interval>, right: ReadonlyArray<Interval>): number {
  let total = 0;

  for (const [a, b] of left) {
    for (const [c, d] of right) {
      total += Math.max(0, Math.min(b, d) - Math.max(a, c));
    }
  }

  return total;
}

export function computeRoutingReport(events: ReadonlyArray<ReportEvent>): RoutingReport {
  // Stable sort: ties keep input order.
  const ordered = events.map((event, index) => ({ event, index })).sort((a, b) => a.event.at - b.event.at || a.index - b.index);
  // Every tool call, waiting replies included, makes up active time; only calls that did
  // something are counted as calls.
  const allCalls = ordered.flatMap(({ event }) => (event.event === "tool.call" ? [event] : []));
  const calls = allCalls.filter((call) => !call.waiting);
  const ids = new Set<string>();

  for (const { event } of ordered) {
    if ("workspaceId" in event && event.workspaceId !== undefined) {
      ids.add(event.workspaceId);
    }
  }

  const endOfLog = ordered.at(-1)?.event.at ?? 0;

  const onIntervals = machineIntervals(
    ordered.map(({ event }) => event),
    endOfLog,
  );

  const workspaces = [...ids].sort().map((workspaceId): WorkspaceRouting => {
    const every = allCalls.filter((call) => call.workspaceId === workspaceId);
    const own = every.filter((call) => !call.waiting);
    const byClass = emptyClassCounts();

    for (const call of own) {
      byClass[call.class] += 1;
    }

    // The first moment a machine was needed, whether that call ran or only waited for it.
    const firstMachineAt = every.findIndex((call) => call.class === "machine_needed");
    const firstMachine = firstMachineAt === -1 ? -1 : every.slice(0, firstMachineAt).filter((call) => !call.waiting).length;
    const times = every.map((call) => call.at);
    const total = activeMs(times);
    const before = firstMachineAt === -1 ? 0 : activeMs(times.slice(0, firstMachineAt + 1));
    const runner = every.find((call) => call.runner !== undefined)?.runner ?? null;
    const machineWaitMs = every.reduce((sum, call) => sum + (call.waiting ? call.elapsedMs : 0), 0);
    const machineOnActiveMs = runner === null ? 0 : overlapMs(activeIntervals(times), onIntervals.get(runner) ?? []);

    return {
      workspaceId,
      arm: every.find((call) => call.arm === "contract") ? "contract" : "baseline",
      calls: own.length,
      byClass,
      callsBeforeFirstMachine: firstMachine === -1 ? null : firstMachine,
      activeMs: total,
      activeShareBeforeFirstMachine: firstMachine === -1 || total === 0 ? null : before / total,
      verifyRuns: ordered.filter(({ event }) => event.event === "verify.started" && event.workspaceId === workspaceId).length,
      endedInPullRequest: ordered.some(
        ({ event }) => event.event === "workspace.pull_request" && event.workspaceId === workspaceId,
      ),
      runner,
      machineWaitMs,
      machineOnActiveMs,
      machineOnShare: total === 0 ? null : machineOnActiveMs / total,
    };
  });

  const totalActiveMs = workspaces.reduce((sum, workspace) => sum + workspace.activeMs, 0);
  const totalMachineOnMs = workspaces.reduce((sum, workspace) => sum + workspace.machineOnActiveMs, 0);

  const byClass = emptyClassCounts();

  for (const call of calls) {
    byClass[call.class] += 1;
  }

  const needing = workspaces.filter((workspace) => workspace.callsBeforeFirstMachine !== null);

  const armSummary = (arm: Arm): ArmSummary => {
    const own = workspaces.filter((workspace) => workspace.arm === arm);
    const ownNeeding = own.filter((workspace) => workspace.callsBeforeFirstMachine !== null);
    const active = own.reduce((sum, workspace) => sum + workspace.activeMs, 0);

    return {
      workspaces: own.length,
      workspacesNeedingMachine: ownNeeding.length,
      medianCallsBeforeFirstMachine: median(ownNeeding.flatMap((workspace) => workspace.callsBeforeFirstMachine ?? [])),
      medianActiveShareBeforeFirstMachine: median(ownNeeding.flatMap((workspace) => workspace.activeShareBeforeFirstMachine ?? [])),
      verifyRuns: own.reduce((sum, workspace) => sum + workspace.verifyRuns, 0),
      machineOnShare: active === 0 ? null : own.reduce((sum, workspace) => sum + workspace.machineOnActiveMs, 0) / active,
    };
  };

  return {
    workspaces,
    overall: {
      calls: calls.length,
      byClass,
      workspacesNeedingMachine: needing.length,
      workspacesNeverNeedingMachine: workspaces.length - needing.length,
      medianCallsBeforeFirstMachine: median(needing.flatMap((workspace) => workspace.callsBeforeFirstMachine ?? [])),
      medianActiveShareBeforeFirstMachine: median(
        needing.flatMap((workspace) => workspace.activeShareBeforeFirstMachine ?? []),
      ),
      topMachineBinaries: tally(
        calls.flatMap((call) => (call.class === "machine_needed" && call.binary ? [call.binary] : [])),
        10,
      ),
      topUnsupportedForms: tally(
        calls.flatMap((call) => (call.class === "unsupported" && call.form ? [call.form] : [])),
        10,
      ),
      verifyRuns: ordered.filter(({ event }) => event.event === "verify.started").length,
      verifyOutcomes: tally(
        ordered.flatMap(({ event }) => (event.event === "verify.finished" ? [event.status] : [])),
        10,
      ),
      workspacesEndedInPullRequest: workspaces.filter((workspace) => workspace.endedInPullRequest).length,
      machineOnShare: totalActiveMs === 0 ? null : totalMachineOnMs / totalActiveMs,
      machineOnMs: totalMachineOnMs,
      machineWaitMs: workspaces.reduce((sum, workspace) => sum + workspace.machineWaitMs, 0),
      byArm: { baseline: armSummary("baseline"), contract: armSummary("contract") },
    },
  };
}

function percent(share: number | null): string {
  return share === null ? "n/a" : `${(share * 100).toFixed(1)}%`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function classLine(byClass: Readonly<Record<CallClass, number>>): string {
  return CLASSES.map((name) => `${name}=${byClass[name]}`).join(" ");
}

export function formatRoutingReport(report: RoutingReport): string {
  const lines: string[] = [];

  for (const workspace of report.workspaces) {
    lines.push(
      `workspace ${workspace.workspaceId} (${workspace.arm})`,
      `  calls: ${workspace.calls} (${classLine(workspace.byClass)})`,
      `  calls before first machine_needed: ${workspace.callsBeforeFirstMachine ?? "never needed a machine"}`,
      `  active time: ${seconds(workspace.activeMs)}, share before first machine_needed: ${percent(workspace.activeShareBeforeFirstMachine)}`,
      `  verify runs: ${workspace.verifyRuns}`,
      `  ended in a pull request: ${workspace.endedInPullRequest ? "yes" : "no"}`,
      `  machine-on share of active time: ${percent(workspace.machineOnShare)} (${seconds(workspace.machineOnActiveMs)}${workspace.runner === null ? ", no Codespace" : ""})`,
      `  waiting for the machine: ${seconds(workspace.machineWaitMs)}`,
    );
  }

  const overall = report.overall;

  const pairs = (entries: ReadonlyArray<readonly [string, number]>) =>
    entries.length === 0 ? "none" : entries.map(([key, count]) => `${key} (${count})`).join(", ");

  lines.push(
    "overall",
    `  workspaces: ${report.workspaces.length} (${overall.workspacesNeedingMachine} needed a machine, ${overall.workspacesNeverNeedingMachine} never did)`,
    `  calls: ${overall.calls} (${classLine(overall.byClass)})`,
    `  median calls before first machine_needed: ${overall.medianCallsBeforeFirstMachine ?? "n/a"}`,
    `  median share of active time before first machine_needed: ${percent(overall.medianActiveShareBeforeFirstMachine)}`,
    `  top machine_needed binaries: ${pairs(overall.topMachineBinaries)}`,
    `  top unsupported forms: ${pairs(overall.topUnsupportedForms)}`,
    `  verify runs: ${overall.verifyRuns} (outcomes: ${pairs(overall.verifyOutcomes)})`,
    `  workspaces ended in a pull request: ${overall.workspacesEndedInPullRequest}`,
    `  machine-on share of active time: ${percent(overall.machineOnShare)} (${seconds(overall.machineOnMs)} of active time with a Codespace on)`,
    `  waiting for the machine: ${seconds(overall.machineWaitMs)} (replies where nothing ran yet; not counted as calls)`,
  );

  for (const arm of ARMS) {
    const summary = overall.byArm[arm];

    if (summary.workspaces > 0) {
      lines.push(
        `arm ${arm}: ${summary.workspaces} workspace(s), ${summary.workspacesNeedingMachine} needed a machine`,
        `  median calls before first machine_needed: ${summary.medianCallsBeforeFirstMachine ?? "n/a"}, median share of active time before it: ${percent(summary.medianActiveShareBeforeFirstMachine)}`,
        `  verify runs: ${summary.verifyRuns}, machine-on share of active time: ${percent(summary.machineOnShare)}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
