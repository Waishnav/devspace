import { runDurableObjectAlarm } from "cloudflare:test";
import { formatReadOutput } from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BASE_FILES, FakeGitHub, FakeRunner, runnerStub, seedUser, seedWorkspace, settle, waitConnected, workspaceStub } from "./runner-fixtures.ts";

const ORG = "org_drain";
const REPO = "Waishnav/devspace-test-env";
const PATHS = ["src/a.ts", "src/b.ts"] as const;
const DEVCONTAINER = ".devcontainer/devspace/devcontainer.json";

type Drain = "stop" | "alarm" | "destroy" | "rebuild";

/** Where, inside the drain, the interleaved calls arrive. */
type Point = "handoff_out" | "ack" | "github";

/** What an agent's machine commands do meanwhile: hand a workspace in, write a file, run a command that writes. */
type Injected =
  | { readonly kind: "handIn"; readonly ws: 0 | 1 }
  | { readonly kind: "write"; readonly ws: 0 | 1; readonly path: (typeof PATHS)[number]; readonly value: string }
  | { readonly kind: "exec"; readonly ws: 0 | 1; readonly path: (typeof PATHS)[number]; readonly value: string };

const wsArb = fc.constantFrom(0 as const, 1 as const);
const pathArb = fc.constantFrom(...PATHS);
const valueArb = fc.stringMatching(/^[a-z]{1,5}$/);

const injectedArb: fc.Arbitrary<Injected> = fc.oneof(
  fc.record({ kind: fc.constant("handIn" as const), ws: wsArb }),
  fc.record({ kind: fc.constant("write" as const), ws: wsArb, path: pathArb, value: valueArb }),
  fc.record({ kind: fc.constant("exec" as const), ws: wsArb, path: pathArb, value: valueArb }),
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  drain: fc.constantFrom<Drain>("stop", "alarm", "destroy", "rebuild"),
  point: fc.constantFrom<Point>("handoff_out", "ack", "github"),
  secondHeld: fc.boolean(),
  injected: fc.array(injectedArb, { minLength: 1, maxLength: 4 }),
});

type Scenario = { readonly drain: Drain; readonly point: Point; readonly secondHeld: boolean; readonly injected: ReadonlyArray<Injected> };

// The reviewer's sequence: Delete (no force) syncs back, the agent then hands a workspace in and
// writes, GitHub's delete completes, and the workspace is released to the stale edge copy.
const KNOWN_COUNTEREXAMPLES: Scenario[] = [
  { drain: "destroy", point: "github", secondHeld: false, injected: [{ kind: "handIn", ws: 1 }, { kind: "write", ws: 1, path: "src/a.ts", value: "lost" }] },
  { drain: "stop", point: "ack", secondHeld: false, injected: [{ kind: "handIn", ws: 0 }, { kind: "write", ws: 0, path: "src/b.ts", value: "late" }] },
  { drain: "rebuild", point: "github", secondHeld: true, injected: [{ kind: "handIn", ws: 0 }, { kind: "exec", ws: 0, path: "src/a.ts", value: "gone" }] },
];

let run = 0;

/**
 * Draining laws: for any interleaving of handoffIn / fileOp / exec with a stop (stopNow or the idle
 * alarm), a non-forced destroy or a rebuild,
 * - every write that returned success exists afterwards on the side that owns the workspace;
 * - no stopped or deleted Codespace is left owning a workspace unless the workspace is `needs_wake`
 *   on a Codespace whose disk still exists.
 */
describe("draining model", () => {
  it("never acknowledges a write that a stop, destroy or rebuild then loses", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        run += 1;
        const github = new FakeGitHub();
        github.install();
        const user = await seedUser(github, `user_drain_${run}`, 7000 + run);
        const stub = runnerStub(user.userId, REPO);
        const startInput = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: DEVCONTAINER };
        const started = await stub.ensureStarted(startInput);

        if (!started.ok) {
          throw new Error(started.error);
        }

        const codespaceName = started.codespaceName;
        github.setState(codespaceName, "Available");
        const runner = new FakeRunner(codespaceName, REPO, user.codespaceToken);
        expect(await runner.connect()).toBe(101);
        await waitConnected(stub);

        const workspaceIds = [`ws_drain_${run}_0`, `ws_drain_${run}_1`] as const;
        const truth = workspaceIds.map(() => new Map<string, string>([...BASE_FILES]));

        for (const workspaceId of workspaceIds) {
          await seedWorkspace(ORG, workspaceId, user.userId, REPO);
        }

        // A fresh stub per call: the GitHub hooks run inside the runner object's own I/O context.
        const handIn = (ws: 0 | 1) => runnerStub(user.userId, REPO).handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId: workspaceIds[ws] });

        // ws 0 is held with a change, so every drain has a sync-back to do; ws 1 maybe.
        expect((await handIn(0)).ok).toBe(true);
        expect((await stub.fileOp({ organizationId: ORG, workspaceId: workspaceIds[0], userId: user.userId, operation: { op: "write", path: "src/a.ts", content: "held" } })).ok).toBe(true);
        truth[0]?.set("src/a.ts", "held");

        if (scenario.secondHeld) {
          expect((await handIn(1)).ok).toBe(true);
        }

        const inject = async () => {
          for (const op of scenario.injected) {
            const workspaceId = workspaceIds[op.ws];

            if (op.kind === "handIn") {
              await handIn(op.ws);
            } else if (op.kind === "write") {
              const written = await runnerStub(user.userId, REPO).fileOp({ organizationId: ORG, workspaceId, userId: user.userId, operation: { op: "write", path: op.path, content: op.value } });

              if (written.ok) {
                truth[op.ws]?.set(op.path, op.value);
              }
            } else {
              const ran = await runnerStub(user.userId, REPO).exec({ organizationId: ORG, workspaceId, userId: user.userId, command: `write ${op.path} ${op.value}`, waitMs: 2000 });

              if (ran.ok && ran.status === "finished" && ran.outcome?.exitCode === 0) {
                truth[op.ws]?.set(op.path, op.value);
              }
            }
          }
        };

        if (scenario.point === "handoff_out") {
          runner.beforeHandoffOutReply = inject;
        } else if (scenario.point === "ack") {
          runner.beforeAckReply = inject;
        } else if (scenario.drain === "destroy" || scenario.drain === "rebuild") {
          github.beforeDelete = inject;
        } else {
          github.beforeStop = inject;
        }

        // GitHub deleting the Codespace deletes its disk.
        const deleteCodespace = () => {
          if (!github.codespaces.has(codespaceName)) {
            runner.worktrees.clear();
          }
        };

        switch (scenario.drain) {
          case "stop":
            await stub.stopNow({ userId: user.userId, repo: REPO, githubToken: user.appToken });
            break;
          case "alarm":
            await runDurableObjectAlarm(stub);
            break;
          case "destroy":
            await stub.destroyCodespace({ userId: user.userId, repo: REPO, githubToken: user.appToken, workspaces: workspaceIds.map((workspaceId) => ({ organizationId: ORG, workspaceId })) });
            break;
          case "rebuild":
            await stub.rebuild({ ...startInput, workspaces: workspaceIds.map((workspaceId) => ({ organizationId: ORG, workspaceId })) });
            break;
        }

        await settle();
        deleteCodespace();
        const live = github.codespaces.get(codespaceName)?.codespace;
        const runnerUp = (await stub.getRunnerStatus()).connected;

        for (const [index, workspaceId] of workspaceIds.entries()) {
          const ownership = await workspaceStub(ORG, workspaceId).getOwnership(ORG);
          expect(ownership.ok).toBe(true);
          const owner = ownership.ok ? ownership.ownership.owner : "edge";
          const label = `${workspaceId} after ${JSON.stringify(scenario)}`;

          if (owner === "codespace") {
            // Only a Codespace that is still up, with its runner connected, may hold a workspace.
            expect(live?.state !== "Shutdown" && live !== undefined && runnerUp, `${label}: held by a stopped or deleted Codespace`).toBe(true);
          }

          if (owner === "needs_wake") {
            expect(live, `${label}: needs_wake on a deleted Codespace`).toBeDefined();
          }

          for (const path of PATHS) {
            const expected = truth[index]?.get(path) ?? null;

            if (owner === "edge") {
              const read = await workspaceStub(ORG, workspaceId).readFile({ organizationId: ORG, path });
              expect(read.ok ? read.content : null, `${label}: edge ${path}`).toBe(expected === null ? null : formatReadOutput(expected));
            } else {
              expect(runner.read(workspaceId, path), `${label}: worktree ${path}`).toBe(expected);
            }
          }
        }

        runner.disconnect();
      }),
      { numRuns: 40, endOnFailure: true, examples: KNOWN_COUNTEREXAMPLES.map((scenario) => [scenario]) },
    );
  }, 600_000);
});
