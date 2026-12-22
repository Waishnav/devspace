import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { formatReadOutput, MAX_WORKSPACE_FILE_BYTES } from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { WorkspaceOwner } from "../src/workspace-rpc.ts";
import {
  BASE_FILES,
  FakeGitHub,
  FakeRunner,
  runnerStub,
  seedUser,
  seedWorkspace,
  waitConnected,
  workspaceStub,
} from "./runner-fixtures.ts";

const ORG = "org_model";
const REPO = "Waishnav/devspace-test-env";
const WS = "ws_model";
const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts"] as const;

type Path = (typeof PATHS)[number];

type Op =
  | { readonly kind: "edgeWrite"; readonly path: Path; readonly value: string }
  | { readonly kind: "wake" }
  | { readonly kind: "codespaceWrite"; readonly path: Path; readonly value: string }
  | { readonly kind: "codespaceDelete"; readonly path: Path }
  | { readonly kind: "codespaceRevert"; readonly path: Path }
  | { readonly kind: "stop"; readonly how: "clean" | "partial" | "failed" | "disconnected"; readonly path: Path }
  | { readonly kind: "evict" }
  /** A file the edge cannot take (over its per-file ceiling), reported by the runner as an ordinary change. */
  | { readonly kind: "codespaceWriteHuge"; readonly path: Path }
  /** The runner's pool makes room: it removes every worktree it believes the edge already holds. */
  | { readonly kind: "prune" };

const HUGE = "h".repeat(MAX_WORKSPACE_FILE_BYTES + 1);

const pathArb = fc.constantFrom(...PATHS);
const valueArb = fc.stringMatching(/^[a-z]{1,6}$/);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("edgeWrite" as const), path: pathArb, value: valueArb }) },
  { weight: 3, arbitrary: fc.constant({ kind: "wake" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("codespaceWrite" as const), path: pathArb, value: valueArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("codespaceDelete" as const), path: pathArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("codespaceRevert" as const), path: pathArb }) },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("stop" as const), how: fc.constantFrom("clean" as const, "partial" as const, "failed" as const, "disconnected" as const), path: pathArb }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "evict" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("codespaceWriteHuge" as const), path: pathArb }) },
  { weight: 2, arbitrary: fc.constant({ kind: "prune" as const }) },
);

// Counterexamples found against the contract where reporting alone made a worktree synced.
const KNOWN_COUNTEREXAMPLES: Op[][] = [
  // The edge refuses a reported file; the runner counted the report as synced and pruned the only copy.
  [{ kind: "wake" }, { kind: "codespaceWriteHuge", path: "src/a.ts" }, { kind: "stop", how: "clean", path: "src/b.ts" }, { kind: "prune" }],
  // A freshly handed-in worktree counted as synced and was pruned while the Codespace owned it.
  [{ kind: "wake" }, { kind: "prune" }, { kind: "codespaceWrite", path: "src/b.ts", value: "c" }],
];

let run = 0;

/**
 * Ownership laws, for any interleaving of edge edits, wake, Codespace edits and
 * reverts, stops with clean / partial / failed / missed sync-backs, and eviction:
 * - the edge and the runner never both accept writes;
 * - no accepted change is lost: the authoritative side always holds the latest value of every path;
 * - a missed or partial sync-back always leaves `needs_wake`, a clean one `edge`;
 * - a workspace whose worktree holds unsynced work is never sent `handoff_in`.
 */
describe("ownership model", () => {
  it("holds the ownership laws for any interleaving", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 14 }), async (ops) => {
        run += 1;
        const github = new FakeGitHub();
        github.install();
        const user = await seedUser(github, `user_model_${run}`, 1000 + run);
        const stub = runnerStub(user.userId, REPO);
        const startInput = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" };
        const started = await stub.ensureStarted(startInput);

        if (!started.ok) {
          throw new Error(started.error);
        }

        const runner = new FakeRunner(started.codespaceName, REPO, user.codespaceToken);
        await seedWorkspace(ORG, `${WS}_${run}`, user.userId, REPO);
        const workspaceId = `${WS}_${run}`;
        const edge = workspaceStub(ORG, workspaceId);

        // The model: who owns the files, whether the Codespace is up, and the truth per path.
        let owner: WorkspaceOwner = "edge";
        let awake = false;
        const truth = new Map<string, string | null>(PATHS.map((path) => [path, BASE_FILES.get(path) ?? null]));
        // What the edge confirmed at the last clean sync-back, until the next wake.
        let acknowledged: Map<string, string | null> | null = null;

        const runnerAccepts = async (): Promise<boolean> => {
          const status = await stub.getRunnerStatus();

          return status.connected && status.ownedWorkspaces.some((entry) => entry.workspaceId === workspaceId && entry.status === "owned");
        };

        for (const op of ops) {
          switch (op.kind) {
            case "edgeWrite": {
              const result = await edge.writeFile({ organizationId: ORG, path: op.path, content: op.value });
              expect(result.ok, `edge write while ${owner}`).toBe(owner === "edge");

              if (result.ok) {
                truth.set(op.path, op.value);
              }

              break;
            }

            case "wake": {
              if (!awake) {
                const again = await stub.ensureStarted(startInput);
                expect(again.ok).toBe(true);
                github.setState(started.codespaceName, "Available");
                expect(await runner.connect()).toBe(101);
                await waitConnected(stub);
                awake = true;
              }

              const handed = await stub.handoffIn({ operationId: "op", userId: user.userId, repo: REPO, organizationId: ORG, workspaceId });
              expect(handed.ok, handed.ok ? "" : handed.error).toBe(true);
              owner = "codespace";
              acknowledged = null;
              break;
            }

            case "codespaceWrite": {
              const result = await stub.fileOp({ organizationId: ORG, userId: user.userId, workspaceId, operation: { op: "write", path: op.path, content: op.value } });
              expect(result.ok, `runner write while ${owner}, awake=${awake}`).toBe(owner === "codespace" && awake);

              if (result.ok) {
                truth.set(op.path, op.value);
              }

              break;
            }

            case "codespaceWriteHuge": {
              if (owner !== "edge" && awake && runner.worktrees.has(workspaceId)) {
                runner.write(workspaceId, op.path, HUGE);
                truth.set(op.path, HUGE);
              }

              break;
            }

            case "prune": {
              for (const removed of runner.prune()) {
                // Law: the runner only removes a worktree the edge took back, holding exactly what
                // the edge acknowledged. Edge edits made since then supersede it; nothing else may.
                expect(owner, "pruned while the Codespace owns the files").toBe("edge");
                expect(acknowledged, "pruned without an acknowledged sync-back").not.toBeNull();

                for (const path of PATHS) {
                  expect(removed.files.get(path) ?? null, `pruned ${path}`).toBe(acknowledged?.get(path) ?? null);
                }
              }

              break;
            }

            case "codespaceDelete":
            case "codespaceRevert": {
              // A command in the worktree (`rm`, `git checkout -- path`): only possible while the Codespace holds it.
              if (owner !== "edge" && awake && runner.worktrees.has(workspaceId)) {
                const value = op.kind === "codespaceDelete" ? null : (BASE_FILES.get(op.path) ?? null);
                runner.write(workspaceId, op.path, value);
                truth.set(op.path, value);
              }

              break;
            }

            case "stop": {
              if (!awake) {
                break;
              }

              const worktree = runner.worktrees.get(workspaceId);
              let lossy = false;

              if (op.how === "disconnected") {
                runner.disconnect();
                await waitConnected(stub, false);
                lossy = true;
              } else if (op.how === "failed") {
                runner.failHandoffOut = true;
                lossy = true;
              } else if (op.how === "partial") {
                runner.skipPaths.add(op.path);
                lossy = worktree !== undefined && worktree.baseline.get(op.path) !== worktree.files.get(op.path);
              }

              // The edge refuses anything over its per-file ceiling, whatever the runner reported.
              if (worktree && [...worktree.files].some(([path, content]) => content.length > MAX_WORKSPACE_FILE_BYTES && worktree.baseline.get(path) !== content)) {
                lossy = true;
              }

              await runDurableObjectAlarm(stub);
              runner.failHandoffOut = false;
              runner.skipPaths.clear();
              runner.disconnect();
              awake = false;

              if (owner !== "edge") {
                owner = lossy ? "needs_wake" : "edge";
                acknowledged = lossy ? null : new Map(truth);
              }

              break;
            }

            case "evict":
              // Evicting an object that is not running is a no-op for the laws.
              await evictDurableObject(stub).catch(() => undefined);
              await evictDurableObject(edge).catch(() => undefined);
              break;
          }

          // Laws, after every step.
          const ownership = await edge.getOwnership(ORG);
          expect(ownership.ok).toBe(true);
          const actualOwner = ownership.ok ? ownership.ownership.owner : "edge";
          expect(actualOwner, `after ${JSON.stringify(op)}`).toBe(owner);
          expect(actualOwner === "edge" && (await runnerAccepts()), "both sides accept writes").toBe(false);
          expect(runner.unsyncedHandoffIns).toBe(0);

          for (const path of PATHS) {
            const expected = truth.get(path) ?? null;

            if (actualOwner === "edge") {
              const read = await edge.readFile({ organizationId: ORG, path });
              expect(read.ok ? read.content : null, `edge ${path}`).toBe(expected === null ? null : formatReadOutput(expected));
            } else {
              expect(runner.read(workspaceId, path), `worktree ${path}`).toBe(expected);
            }
          }
        }
      }),
      { numRuns: 40, endOnFailure: true, examples: KNOWN_COUNTEREXAMPLES.map((ops) => [ops]) },
    );
  }, 600_000);
});
