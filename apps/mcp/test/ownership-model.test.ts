import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { formatReadOutput } from "@devspace/core";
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
  | { readonly kind: "evict" };

const pathArb = fc.constantFrom(...PATHS);
const valueArb = fc.stringMatching(/^[a-z]{1,6}$/);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("edgeWrite" as const), path: pathArb, value: valueArb }),
  fc.constant({ kind: "wake" as const }),
  fc.record({ kind: fc.constant("codespaceWrite" as const), path: pathArb, value: valueArb }),
  fc.record({ kind: fc.constant("codespaceDelete" as const), path: pathArb }),
  fc.record({ kind: fc.constant("codespaceRevert" as const), path: pathArb }),
  fc.record({ kind: fc.constant("stop" as const), how: fc.constantFrom("clean" as const, "partial" as const, "failed" as const, "disconnected" as const), path: pathArb }),
  fc.constant({ kind: "evict" as const }),
);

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
        const startInput = { operationId: "op", userId: user.userId, repo: REPO, githubToken: user.appToken, ref: "main" };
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
        const truth = new Map<string, string | null>(PATHS.map((path) => [path, BASE_FILES[path] ?? null]));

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
              break;
            }
            case "codespaceWrite": {
              const result = await stub.fileOp({ organizationId: ORG, workspaceId, operation: { op: "write", path: op.path, content: op.value } });
              expect(result.ok, `runner write while ${owner}, awake=${awake}`).toBe(owner === "codespace" && awake);

              if (result.ok) {
                truth.set(op.path, op.value);
              }

              break;
            }
            case "codespaceDelete":
            case "codespaceRevert": {
              // A command in the worktree (`rm`, `git checkout -- path`): only possible while the Codespace holds it.
              if (owner !== "edge" && awake && runner.worktrees.has(workspaceId)) {
                const value = op.kind === "codespaceDelete" ? null : (BASE_FILES[op.path] ?? null);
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

              await runDurableObjectAlarm(stub);
              runner.failHandoffOut = false;
              runner.skipPaths.clear();
              runner.disconnect();
              awake = false;

              if (owner !== "edge") {
                owner = lossy ? "needs_wake" : "edge";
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
      { numRuns: 30, endOnFailure: true },
    );
  }, 600_000);
});
