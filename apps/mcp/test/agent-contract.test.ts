import { COMPUTE_MODES, DEVSPACE_VERIFY_WORKFLOW_PATH, HEAVY_BINARY_VERIFY_LINE, VIRTUAL_SETUP_SKILL_PATH, formatHeavyBinaryRedirect } from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CONTRACT_INSTRUCTIONS, MEASURED, contractArm, describeCapabilities, wallFor, withoutFalseRedirect, type WorkspaceComputeState } from "../src/agent-contract.ts";
import { NOTHING_RAN_YET, decideRoute } from "../src/codespace-routing.ts";
import { verifyCommandRefusal } from "../src/verify-args.ts";

/** Size budgets for what the agent reads on every session. */
const INSTRUCTIONS_BUDGET = 800;
const CAPABILITIES_BUDGET = 700;

// A long settings URL, so the budget holds for real deployments too.
const LINKS = { repoSettingsUrl: "https://app.devspace.example-organization-domain.dev/repos" };

const stateArb: fc.Arbitrary<WorkspaceComputeState> = fc.record({
  computeMode: fc.constantFrom(...COMPUTE_MODES),
  codespacesEnabled: fc.boolean(),
  hasVerifyWorkflow: fc.boolean(),
  supportsVerifyCommand: fc.boolean(),
  allowVerifyCommand: fc.boolean(),
  codespace: fc.constantFrom("running", "stopped", "none"),
  idleMinutes: fc.integer({ min: 1, max: 60 }),
  verifyRunsPerDay: fc.integer({ min: 1, max: 10_000 }),
});

/** Words that describe DevSpace's plumbing rather than anything the agent decides. */
const INTERNAL = /worktree|runner|handoff|hand off|durable object|edge vfs|\bvfs\b|isolate|shadow/i;

/**
 * The row of docs/v2-plan.md section 7's table this workspace is in, from the same routing
 * decision and --cmd check the server makes when a call arrives.
 */
function expectedRow(state: WorkspaceComputeState) {
  const route = decideRoute({ owner: "edge", computeMode: state.computeMode, codespacesEnabled: state.codespacesEnabled, call: { kind: "bash", needsMachine: true } });
  const machine = route === "wake";
  const cmd = verifyCommandRefusal({ hasDevspaceWorkflow: state.hasVerifyWorkflow, supportsVerifyCommand: state.supportsVerifyCommand }, state.allowVerifyCommand, "x/y") === null;

  return { machine, ci: state.hasVerifyWorkflow, cmd, canEnableCodespace: state.codespacesEnabled && !machine };
}

describe("agent-facing contract", () => {
  it("the switch is off unless set to true", () => {
    expect(contractArm({})).toBe("baseline");
    expect(contractArm({ DEVSPACE_AGENT_CONTRACT: "false" })).toBe("baseline");
    expect(contractArm({ DEVSPACE_AGENT_CONTRACT: "1" })).toBe("baseline");
    expect(contractArm({ DEVSPACE_AGENT_CONTRACT: "true" })).toBe("contract");
  });

  it("the capability text matches the table row the routing puts the workspace in, and claims nothing else", () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const text = describeCapabilities(state, LINKS);
        const row = expectedRow(state);

        // Running a command: in the Codespace only when the routing would wake it.
        expect(text.includes("run in the user's Codespace"), text).toBe(row.machine);
        expect(text.includes("No Linux machine"), text).toBe(!row.machine);

        // devspace verify: CI only when the workflow exists.
        expect(text.includes("`devspace verify [target]`"), text).toBe(row.ci);
        expect(/No CI workflow|no CI workflow/.test(text), text).toBe(!row.ci);
        // --cmd offered exactly when verify would accept it.
        expect(text.includes('`devspace verify --cmd "<command>"`'), text).toBe(row.ci && row.cmd);

        // The way forward names only what the user can actually turn on.
        expect(text.includes(LINKS.repoSettingsUrl), text).toBe(row.canEnableCodespace);
        expect(text.includes(VIRTUAL_SETUP_SKILL_PATH), text).toBe(!row.ci && !row.machine);

        // Costs, from measurements and settings.
        if (row.machine) {
          if (state.codespace === "running") {
            expect(text).toContain("It is running now.");
          } else {
            expect(text).toContain(`about ${state.codespace === "stopped" ? MEASURED.stoppedCodespaceSeconds : MEASURED.newCodespaceSeconds} seconds`);
            // Quotes the words the server's waiting replies actually use.
            expect(text).toContain(`"${NOTHING_RAN_YET}": run the same command again`);
          }

          expect(text).toContain(`stops after ${state.idleMinutes} idle minutes`);
          expect(text).toContain("billed to their GitHub account");
        }

        if (row.ci) {
          expect(text).toContain(`about ${MEASURED.verifyRunSeconds} seconds`);
          expect(text).toContain(`${state.verifyRunsPerDay} a day`);
        }

        expect(text).not.toMatch(INTERNAL);
        expect(text.length).toBeLessThanOrEqual(CAPABILITIES_BUDGET);
      }),
      { numRuns: 500 },
    );
  });

  it("a wall appears exactly when the mode cannot do the call, and names only a real way forward", () => {
    fc.assert(
      fc.property(stateArb, fc.constantFrom("machine_command" as const, "verify" as const), (state, hit) => {
        const row = expectedRow(state);
        const wall = wallFor(state, LINKS, hit);
        const blocked = hit === "machine_command" ? !row.machine : !row.ci;

        expect(wall !== null).toBe(blocked);

        if (wall !== null) {
          expect(wall.startsWith("[devspace] ")).toBe(true);
          expect(wall.includes(LINKS.repoSettingsUrl)).toBe(row.canEnableCodespace);
          expect(wall.includes(DEVSPACE_VERIFY_WORKFLOW_PATH)).toBe(!row.ci && !row.machine);
          expect(wall).not.toMatch(INTERNAL);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("a refused command suggests CI only where a CI workflow exists, and keeps the rest of its output", () => {
    fc.assert(
      fc.property(stateArb, fc.string(), (state, before) => {
        const output = `${before}\n${formatHeavyBinaryRedirect("npm", ["test"])}`;
        const shown = withoutFalseRedirect(output, state);

        expect(shown.includes(HEAVY_BINARY_VERIFY_LINE)).toBe(state.hasVerifyWorkflow);
        expect(shown.split("\n").filter((line) => line !== HEAVY_BINARY_VERIFY_LINE)).toEqual(output.split("\n").filter((line) => line !== HEAVY_BINARY_VERIFY_LINE));
      }),
      { numRuns: 200 },
    );
  });

  it("the instructions stay short and free of internal vocabulary", () => {
    expect(CONTRACT_INSTRUCTIONS.length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
    expect(CONTRACT_INSTRUCTIONS).not.toMatch(INTERNAL);
  });
});
