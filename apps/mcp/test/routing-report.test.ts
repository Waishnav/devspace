import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { computeRoutingReport, median, parseReportEvents, type ReportEvent } from "../src/routing-report.ts";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const WORKSPACES = ["ws_a", "ws_b", "ws_c"];
const BINARIES = ["pnpm", "tsc", "cargo"];
const FORMS = ["git grep", "rg -U", "gh --json"];

const callArb = fc.record({
  kind: fc.constant("call" as const),
  workspaceId: fc.option(fc.constantFrom(...WORKSPACES), { nil: undefined, freq: 8 }),
  class: fc.constantFrom("edge", "edge", "machine_needed", "unsupported", "verify"),
  binary: fc.constantFrom(...BINARIES),
  form: fc.constantFrom(...FORMS),
  // Gaps around the 5-minute idle threshold, plus equal timestamps.
  gapMs: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 290_000, max: 310_000 }), fc.integer({ min: 600_000, max: 3_600_000 })),
});

const otherArb = fc.record({
  kind: fc.constantFrom("verify.started" as const, "verify.finished" as const, "workspace.pull_request" as const),
  workspaceId: fc.constantFrom(...WORKSPACES),
  status: fc.constantFrom("passed", "failed", "push_failed"),
  gapMs: fc.integer({ min: 0, max: 60_000 }),
});

const streamArb = fc.array(fc.oneof({ arbitrary: callArb, weight: 4 }, { arbitrary: otherArb, weight: 1 }), { maxLength: 60 });

type ArbitraryValue<A> = A extends fc.Arbitrary<infer T> ? T : never;

type Generated = ArbitraryValue<typeof streamArb>[number];

/** Log lines as logRoutingEvent writes them, with a running clock. */
function toLines(stream: ReadonlyArray<Generated>): string[] {
  let clock = T0;

  return stream.map((item) => {
    clock += item.gapMs;
    const timestamp = new Date(clock).toISOString();

    if (item.kind === "call") {
      return JSON.stringify({
        timestamp,
        origin: "mcp",
        event: "tool.call",
        organizationId: "org_x",
        // Undefined fields are dropped by JSON.stringify, as in logRoutingEvent.
        workspaceId: item.workspaceId,
        tool: "bash",
        class: item.class,
        binary: item.class === "machine_needed" ? item.binary : undefined,
        family: item.class === "unsupported" ? "git" : undefined,
        form: item.class === "unsupported" ? item.form : undefined,
        isError: false,
        elapsedMs: 3,
      });
    }

    return JSON.stringify({
      timestamp,
      origin: "mcp",
      event: item.kind,
      organizationId: "org_x",
      workspaceId: item.workspaceId,
      status: item.kind === "verify.finished" ? item.status : undefined,
      resumed: item.kind === "verify.finished" ? false : undefined,
      target: item.kind === "verify.started" ? "all" : undefined,
    });
  });
}

/** The definitions in routing-report.ts, computed the plain way over the generated stream. */
function reference(stream: ReadonlyArray<Generated>) {
  let clock = T0;

  const timed = stream.map((item) => {
    clock += item.gapMs;

    return { ...item, at: clock };
  });

  const ids = [...new Set(timed.flatMap((item) => (item.workspaceId ? [item.workspaceId] : [])))].sort();

  const workspaces = ids.map((id) => {
    const calls = timed.filter((item) => item.kind === "call" && item.workspaceId === id);
    let active = 0;
    let activeBefore = 0;
    let firstMachine: number | null = null;

    calls.forEach((call, index) => {
      if (index > 0) {
        const gap = call.at - (calls[index - 1]?.at ?? call.at);
        const counted = gap > 5 * 60 * 1000 ? 0 : gap;
        active += counted;

        if (firstMachine === null) {
          activeBefore += counted;
        }
      }

      if (firstMachine === null && call.kind === "call" && call.class === "machine_needed") {
        firstMachine = index;
      }
    });

    return {
      workspaceId: id,
      calls: calls.length,
      callsBeforeFirstMachine: firstMachine,
      activeMs: active,
      activeShareBeforeFirstMachine: firstMachine === null || active === 0 ? null : activeBefore / active,
      verifyRuns: timed.filter((item) => item.kind === "verify.started" && item.workspaceId === id).length,
      endedInPullRequest: timed.some((item) => item.kind === "workspace.pull_request" && item.workspaceId === id),
    };
  });

  const needing = workspaces.filter((workspace) => workspace.callsBeforeFirstMachine !== null);

  return {
    workspaces,
    calls: timed.filter((item) => item.kind === "call").length,
    medianCalls: median(needing.map((workspace) => workspace.callsBeforeFirstMachine ?? 0)),
    medianShare: median(needing.flatMap((workspace) => workspace.activeShareBeforeFirstMachine ?? [])),
    verifyRuns: timed.filter((item) => item.kind === "verify.started").length,
    endedInPr: workspaces.filter((workspace) => workspace.endedInPullRequest).length,
  };
}

function project(events: ReadonlyArray<ReportEvent>) {
  const report = computeRoutingReport(events);

  return {
    // Machine-on fields have their own test below; these streams carry no machine events.
    workspaces: report.workspaces.map(({ arm: _arm, byClass: _byClass, runner: _runner, machineOnActiveMs: _on, machineOnShare: _share, machineWaitMs: _wait, ...rest }) => rest),
    calls: report.overall.calls,
    medianCalls: report.overall.medianCallsBeforeFirstMachine,
    medianShare: report.overall.medianActiveShareBeforeFirstMachine,
    verifyRuns: report.overall.verifyRuns,
    endedInPr: report.overall.workspacesEndedInPullRequest,
  };
}

const noiseArb = fc.oneof(
  fc.constant("[wrangler:info] Ready on http://127.0.0.1:8787"),
  fc.constant('{"timestamp":"2026-12-01T00:00:00.000Z","event":"workspace.hydrate_snapshot.ready","origin":"rpc"}'),
  fc.constant('{"event":"tool.call","class":"edge"}'),
  fc.constant('{"timestamp":"2026-12-01T00:00:00.000Z","event":"tool.call","class":"teleport"}'),
  fc.constant("{not json"),
  fc.constant(""),
  fc.string(),
);

const LoggedLine = z.looseObject({ event: z.string(), workspaceId: z.string().optional() });

/** Gives each workspace an experiment arm, as the server stamps it on every tool call. */
function withArms(lines: ReadonlyArray<string>, contract: ReadonlySet<string>): string[] {
  return lines.map((line) => {
    const record = LoggedLine.parse(JSON.parse(line));

    if (record.event !== "tool.call") {
      return line;
    }

    return JSON.stringify({ ...record, arm: record.workspaceId !== undefined && contract.has(record.workspaceId) ? "contract" : "baseline" });
  });
}

describe("routing report", () => {
  it("each arm's summary is the report of that arm's workspaces alone", () => {
    fc.assert(
      fc.property(streamArb, fc.subarray(WORKSPACES), (stream, contractIds) => {
        // A workspace's arm is what its tool calls carry, so one with no tool calls is baseline.
        const contract = new Set(contractIds.filter((id) => stream.some((item) => item.kind === "call" && item.workspaceId === id)));
        const lines = withArms(toLines(stream), contract);
        const full = computeRoutingReport(parseReportEvents(lines.join("\n")));

        for (const arm of ["baseline", "contract"] as const) {
          const own = (id: string | undefined) => id !== undefined && contract.has(id) === (arm === "contract");
          const alone = computeRoutingReport(parseReportEvents(lines.filter((line) => own(LoggedLine.parse(JSON.parse(line)).workspaceId)).join("\n")));

          expect(full.overall.byArm[arm]).toEqual({
            workspaces: alone.workspaces.length,
            workspacesNeedingMachine: alone.overall.workspacesNeedingMachine,
            medianCallsBeforeFirstMachine: alone.overall.medianCallsBeforeFirstMachine,
            medianActiveShareBeforeFirstMachine: alone.overall.medianActiveShareBeforeFirstMachine,
            verifyRuns: alone.overall.verifyRuns,
            machineOnShare: alone.overall.machineOnShare,
          });
          expect(full.workspaces.filter((workspace) => workspace.arm === arm).map((workspace) => workspace.workspaceId)).toEqual(alone.workspaces.map((workspace) => workspace.workspaceId));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("equals the reference computation for generated event streams", () => {
    fc.assert(
      fc.property(streamArb, (stream) => {
        expect(project(parseReportEvents(toLines(stream).join("\n")))).toEqual(reference(stream));
      }),
      { numRuns: 300 },
    );
  });

  it("is unchanged by interleaved unrelated log lines, prefixes and line endings", () => {
    fc.assert(
      fc.property(streamArb, fc.array(fc.tuple(fc.nat(), noiseArb)), fc.boolean(), (stream, noise, crlf) => {
        const lines = toLines(stream);
        const noisy = lines.map((line, index) => (index % 3 === 0 ? `[mcp] ${line}` : line));

        for (const [position, junk] of noise) {
          noisy.splice(position % (noisy.length + 1), 0, junk);
        }

        expect(project(parseReportEvents(noisy.join(crlf ? "\r\n" : "\n")))).toEqual(project(parseReportEvents(lines.join("\n"))));
      }),
      { numRuns: 300 },
    );
  });

  it("machine-on share: the part of a workspace's active time while its runner's machine was on", () => {
    const t = (seconds: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, seconds)).toISOString();

    const lines = [
      { timestamp: t(0), event: "tool.call", workspaceId: "ws_a", class: "edge", runner: "r1" },
      { timestamp: t(10), event: "machine.on", runner: "r1" },
      { timestamp: t(20), event: "tool.call", workspaceId: "ws_a", class: "machine_needed", runner: "r1" },
      // Found stopped later; it was last seen at t(30).
      { timestamp: t(50), event: "machine.off", runner: "r1", at: t(30) },
      { timestamp: t(40), event: "tool.call", workspaceId: "ws_a", class: "edge" },
      { timestamp: t(0), event: "tool.call", workspaceId: "ws_ci", class: "edge" },
      { timestamp: t(40), event: "tool.call", workspaceId: "ws_ci", class: "edge" },
    ];

    const report = computeRoutingReport(parseReportEvents(lines.map((line) => JSON.stringify(line)).join("\n")));
    const a = report.workspaces.find((workspace) => workspace.workspaceId === "ws_a");

    // ws_a: active 0..40, machine on 10..30 -> 20s of 40s.
    expect(a?.machineOnActiveMs).toBe(20_000);
    expect(a?.machineOnShare).toBe(0.5);
    // Overall: 20s of 80s active (ws_ci never had a machine).
    expect(report.overall.machineOnShare).toBe(0.25);
    expect(computeRoutingReport([]).overall.machineOnShare).toBeNull();
  });
  it("a command that waited for the machine counts once, and its waiting is reported as wait time", () => {
    const t = (seconds: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, seconds)).toISOString();

    const lines = [
      { timestamp: t(0), event: "tool.call", workspaceId: "ws_w", class: "edge", elapsedMs: 30 },
      // Two "Waking..." replies (nothing ran), then the command itself.
      { timestamp: t(20), event: "tool.call", workspaceId: "ws_w", class: "machine_needed", binary: "npm", waitingForMachine: true, elapsedMs: 20_000 },
      { timestamp: t(41), event: "tool.call", workspaceId: "ws_w", class: "machine_needed", binary: "npm", waitingForMachine: true, elapsedMs: 20_000 },
      { timestamp: t(45), event: "tool.call", workspaceId: "ws_w", class: "machine_needed", binary: "npm", elapsedMs: 3_000 },
    ];

    const report = computeRoutingReport(parseReportEvents(lines.map((line) => JSON.stringify(line)).join("\n")));
    const ws = report.workspaces[0];

    expect(ws?.calls).toBe(2);
    expect(ws?.byClass.machine_needed).toBe(1);
    expect(ws?.callsBeforeFirstMachine).toBe(1);
    expect(ws?.machineWaitMs).toBe(40_000);
    expect(report.overall.calls).toBe(2);
    expect(report.overall.topMachineBinaries).toEqual([["npm", 1]]);
    expect(report.overall.machineWaitMs).toBe(40_000);
  });
});
