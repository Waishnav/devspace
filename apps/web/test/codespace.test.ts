import { CODESPACE_MACHINES, REPO_COMPUTE_BOUNDS } from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type CodespaceAction,
  type CodespacePhase,
  IDLE_DEADLINE_GRACE_MS,
  STATUS_POLL_MS,
  actionLabel,
  capResetAt,
  codespacePhase,
  isDestructive,
  offeredActions,
  policyLine,
  statusPollInterval,
  usageLine,
} from "@/lib/codespace";

const PHASES: ReadonlyArray<CodespacePhase> = ["not_created", "starting", "running", "stopped", "error"];
const ACTIONS: ReadonlyArray<CodespaceAction> = ["start", "stop", "rebuild", "delete"];
const KNOWN_STATES = ["not_created", "deleted", "starting", "running", "stopped"];

const phase = fc.constantFrom(...PHASES);

/** What is true of the Codespace in each phase, independent of the buttons. */
function facts(p: CodespacePhase) {
  const known = p !== "error";
  const exists = p === "starting" || p === "running" || p === "stopped";
  const billingCompute = p === "starting" || p === "running";

  return { known, exists, billingCompute, settled: p === "running" || p === "stopped" };
}

function status(state: string) {
  return { state, codespaceName: null, githubUrl: null, secondsUsedToday: 0, connected: false, workspaces: [] };
}

/** Minutes shown by formatDuration: "N min", "N h" or "N h M min". */
function shownMinutes(text: string): number {
  const match = /^(?:(\d+) h)?(?: ?(\d+) min)?/.exec(text);

  return Number(match?.[1] ?? 0) * 60 + Number(match?.[2] ?? 0);
}

describe("offered actions", () => {
  it("offers exactly the actions that make sense in each phase, with or without today's cap reached", () => {
    fc.assert(
      fc.property(phase, fc.boolean(), (p, capReached) => {
        const f = facts(p);
        const offered = new Set(offeredActions(p, capReached));

        // Nothing is offered on a Codespace whose state is unknown. At the cap nothing that needs a
        // new start is offered: a rebuild would delete the Codespace and then be refused its start.
        expect(offered.has("start")).toBe(f.known && !f.billingCompute && !capReached);
        expect(offered.has("stop")).toBe(f.known && f.billingCompute);
        expect(offered.has("rebuild")).toBe(f.known && f.settled && !capReached);
        expect(offered.has("delete")).toBe(f.known && f.exists);
      }),
    );
  });

  it("calls start Warm up exactly when no Codespace exists, and only rebuild and delete need confirming", () => {
    fc.assert(
      fc.property(phase, fc.constantFrom(...ACTIONS), (p, action) => {
        if (action === "start") {
          expect(actionLabel(action, p) === "Warm up").toBe(p === "not_created");
        }

        expect(isDestructive(action)).toBe(action === "rebuild" || action === "delete");
      }),
    );
  });

  it("shows any state the dashboard does not know, and a failed read, as an error rather than guessing", () => {
    fc.assert(
      fc.property(fc.string(), fc.boolean(), (state, failed) => {
        const p = codespacePhase(status(state), failed);

        expect(p === "error").toBe(failed || !KNOWN_STATES.includes(state));
      }),
    );
  });
});

describe("usage line", () => {
  const seconds = fc.integer({ min: 0, max: 3 * 24 * 3600 });
  const cap = fc.integer(REPO_COMPUTE_BOUNDS.codespaceDailyHoursCap);
  const now = fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 });

  it("never shows more time used than the cap, and says the cap is reached exactly when it is", () => {
    fc.assert(
      fc.property(seconds, cap, now, (used, hours, nowMs) => {
        const usage = usageLine(used, hours, nowMs);

        expect(shownMinutes(usage.text)).toBeLessThanOrEqual(hours * 60);
        expect(usage.text).toContain(`of ${hours} h used today`);
        expect(usage.capReached).toBe(used >= hours * 3600);
        expect(usage.text.includes("cap reached")).toBe(usage.capReached);
      }),
    );
  });

  it("never goes down as more time is used", () => {
    fc.assert(
      fc.property(seconds, seconds, cap, now, (a, b, hours, nowMs) => {
        const [low, high] = a <= b ? [a, b] : [b, a];

        expect(shownMinutes(usageLine(low, hours, nowMs).text)).toBeLessThanOrEqual(shownMinutes(usageLine(high, hours, nowMs).text));
      }),
    );
  });

  it("resets at the next UTC midnight: later than now, within a day, and on a day boundary", () => {
    fc.assert(
      fc.property(now, (nowMs) => {
        const reset = capResetAt(nowMs);

        expect(reset).toBeGreaterThan(nowMs);
        expect(reset - nowMs).toBeLessThanOrEqual(24 * 3600 * 1000);
        expect(reset % (24 * 3600 * 1000)).toBe(0);
      }),
    );
  });
});

describe("status polling", () => {
  const now = fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 });
  const deadline = fc.option(fc.integer({ min: -3_600_000, max: 3_600_000 }), { nil: null });

  it("polls only while starting, or once just after a running Codespace's idle deadline", () => {
    fc.assert(
      fc.property(phase, deadline, now, (p, offset, nowMs) => {
        const idleStopAt = offset === null ? null : nowMs + offset;
        const interval = statusPollInterval(p, idleStopAt, nowMs);

        if (p === "starting") {
          expect(interval).toBe(STATUS_POLL_MS);
        } else if (p === "running" && idleStopAt !== null) {
          // One look, never before the deadline and never sooner than the poll interval.
          expect(interval).toBeGreaterThanOrEqual(STATUS_POLL_MS);
          expect(nowMs + Number(interval)).toBeGreaterThan(idleStopAt);
          expect(nowMs + Number(interval)).toBeLessThanOrEqual(Math.max(idleStopAt + IDLE_DEADLINE_GRACE_MS, nowMs + STATUS_POLL_MS));
        } else {
          expect(interval).toBe(false);
        }
      }),
    );
  });

  it("does not poll before the status is known", () => {
    expect(statusPollInterval(null, null, Date.now())).toBe(false);
  });
});

describe("policy line", () => {
  it("names the machine and every limit the user set", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CODESPACE_MACHINES),
        fc.integer(REPO_COMPUTE_BOUNDS.codespaceIdleMinutes),
        fc.integer(REPO_COMPUTE_BOUNDS.codespaceRetentionDays),
        fc.integer(REPO_COMPUTE_BOUNDS.codespaceDailyHoursCap),
        (machine, idle, retention, cap) => {
          const line = policyLine({
            computeMode: "codespace",
            allowVerifyCommand: true,
            codespaceMachine: machine,
            codespaceIdleMinutes: idle,
            codespaceRetentionDays: retention,
            codespaceDailyHoursCap: cap,
          });

          expect(line).toMatch(/^\d-core, /);
          expect(line).toContain(`stops after ${idle} min idle`);
          expect(line).toContain(`deleted after ${retention} day`);
          expect(line).toContain(`${cap} h/day cap`);
        },
      ),
    );
  });
});
