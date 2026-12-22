import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CodespacesClient } from "@devspace/github";
import { setCodespacesPortForTests } from "../src/codespaces-port.ts";
import { decideRoute } from "../src/codespace-routing.ts";
import type { RepoRunnerDO } from "../src/repo-runner-do.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";
import { BASE_FILES, FakeGitHub, FakeRunner, runnerStub, seedUser, seedWorkspace, settle, type TestUser } from "./runner-fixtures.ts";

const DEV_TOKEN = "dev-test-token-123";
const ORG = "org_local_dev";
const USER = "user_local_dev";
const PATHS = ["a.txt", "b.txt", "README.md"] as const;
const VALUES = ["v1", "v2", "v3", "v4"] as const;

const github = new FakeGitHub();

/** GitHub calls that create or start a Codespace: what "a wake" costs. */
let wakes = 0;
let user: TestUser;
let restoreFetch: () => void = () => undefined;

/** The few response fields ensureBootstrapRef reads. */
interface GitHubBody {
  readonly message?: string;
  readonly sha?: string;
  readonly ref?: string;
  readonly default_branch?: string;
  readonly full_name?: string;
  readonly object?: { readonly sha: string; readonly type?: string };
  readonly tree?: { readonly sha: string };
}

/** api.github.com as ensureBootstrapRef sees it: any repository, no devcontainer of its own. */
function stubBootstrapGitHub(): () => void {
  const realFetch = globalThis.fetch;
  const json = (body: GitHubBody, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname !== "api.github.com") {
      return realFetch(input, init);
    }

    const path = decodeURIComponent(url.pathname);

    if (path.includes("/contents/")) return json({ message: "Not Found" }, 404);

    if (path.includes("/git/ref/")) return json({ ref: "refs/heads/main", object: { sha: "1111111111111111111111111111111111111111", type: "commit" } });

    if (request.method === "GET" && path.includes("/git/commits/")) return json({ sha: "1111111111111111111111111111111111111111", tree: { sha: "2222222222222222222222222222222222222222" } });

    if (path.endsWith("/git/trees")) return json({ sha: "3333333333333333333333333333333333333333" }, 201);

    if (path.endsWith("/git/commits")) return json({ sha: "4444444444444444444444444444444444444444" }, 201);

    if (path.includes("/git/refs")) return json({ ref: "refs/heads/devspace-codespace/runner", object: { sha: "4444444444444444444444444444444444444444" } });

    if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return json({ default_branch: "main", full_name: path.slice(7) });

    return json({ message: "Not Found" }, 404);
  });

  return () => spy.mockRestore();
}

beforeAll(async () => {
  user = await seedUser(github, USER, 4242);
  // The dev principal's GitHub token (vitest.config.ts) is this user's app token.
  github.tokens.set("ghu_test_token", 4242);
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, 'dev', 'dev', 1)").bind(ORG).run();

  const port = github.port();
  setCodespacesPortForTests({
    ...port,
    client: (token): CodespacesClient => {
      const client = port.client(token);

      return {
        ...client,
        createRepoCodespace: (input) => {
          wakes += 1;

          return client.createRepoCodespace(input);
        },
        startCodespace: (name) => {
          wakes += 1;

          return client.startCodespace(name);
        },
      };
    },
  });
  restoreFetch = stubBootstrapGitHub();
});

afterAll(() => {
  restoreFetch();
  setCodespacesPortForTests(null);
});

let rpcId = 0;

interface ToolArgs {
  readonly workspace_id: string;
  readonly repo?: string;
  readonly path?: string;
  readonly content?: string;
  readonly command?: string;
}

async function callTool(name: string, args: ToolArgs): Promise<{ text: string; isError: boolean }> {
  rpcId += 1;

  const response = await exports.default.fetch("https://mcp.devspace.test/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${DEV_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } }),
  });

  // SAFETY: the stateless MCP server answers a tools/call with a JSON-RPC result.
  const body = (await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };

  return { text: body.result.content.map((part) => part.text).join("\n"), isError: body.result.isError === true };
}

function api(method: string, path: string): Promise<Response> {
  return exports.default.fetch(`https://mcp.devspace.test${path}`, { method, headers: { Authorization: `Bearer ${DEV_TOKEN}` } });
}

/**
 * Stands in for the devcontainer: whenever GitHub has this repository's Codespace starting,
 * it comes up and its runner dials in. One runner per Codespace; its disk survives stops.
 */
class Boot {
  runner: FakeRunner | null = null;
  /** When GitHub finishes a stop that is under way (ShuttingDown becomes Shutdown); null: never. */
  finishStopsAt: number | null = null;

  constructor(private readonly repo: string) {}

  async tick(): Promise<void> {
    if (this.finishStopsAt !== null && Date.now() >= this.finishStopsAt) {
      for (const codespace of github.live(this.repo)) {
        if (codespace.state === "ShuttingDown") {
          github.setState(codespace.name, "Shutdown");
        }
      }
    }

    const starting = github.live(this.repo).find((codespace) => codespace.state === "Starting");

    if (!starting) {
      return;
    }

    github.setState(starting.name, "Available");

    // A new Codespace (after a delete) has its own, empty disk.
    if (this.runner?.codespaceName !== starting.name) {
      this.runner = new FakeRunner(starting.name, this.repo, user.codespaceToken);
    }

    await this.runner.connect();
  }

  /** Runs `task` while the Codespace may boot underneath it. */
  async during<T>(task: () => Promise<T>): Promise<T> {
    let done = false;

    const loop = (async () => {
      while (!done) {
        await this.tick();
        await settle(1);
      }
    })();

    try {
      return await task();
    } finally {
      done = true;
      await loop;
    }
  }
}

type Action =
  | { readonly kind: "edgeWrite"; readonly path: (typeof PATHS)[number]; readonly value: string }
  | { readonly kind: "read"; readonly path: (typeof PATHS)[number] }
  | { readonly kind: "machine"; readonly path: (typeof PATHS)[number]; readonly value: string }
  | { readonly kind: "cheap" }
  | { readonly kind: "stop" }
  | { readonly kind: "crash" }
  | { readonly kind: "dashboard" };

const pathArb = fc.constantFrom(...PATHS);
const valueArb = fc.constantFrom(...VALUES);

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant("edgeWrite" as const), path: pathArb, value: valueArb }),
  fc.record({ kind: fc.constant("read" as const), path: pathArb }),
  fc.record({ kind: fc.constant("machine" as const), path: pathArb, value: valueArb }),
  fc.constant({ kind: "cheap" as const }),
  fc.constant({ kind: "stop" as const }),
  fc.constant({ kind: "crash" as const }),
  fc.constant({ kind: "dashboard" as const }),
);

let serial = 0;

async function setComputeMode(repo: string, mode: "ci" | "codespace"): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO repo (id, organization_id, full_name, compute_mode, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1) ON CONFLICT (organization_id, full_name) DO UPDATE SET compute_mode = excluded.compute_mode",
  )
    .bind(`repo_${repo}`, ORG, repo.toLowerCase(), mode)
    .run();
}

describe("routing laws", () => {
  it("decideRoute: the side holding the files serves every call; the edge hands over only for a machine command in codespace mode", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("edge" as const, "codespace" as const, "needs_wake" as const),
        fc.constantFrom("ci" as const, "codespace" as const),
        fc.boolean(),
        fc.oneof(fc.constant({ kind: "file" as const }), fc.constant({ kind: "show_changes" as const }), fc.record({ kind: fc.constant("bash" as const), needsMachine: fc.boolean() })),
        (owner, computeMode, codespacesEnabled, call) => {
          const route = decideRoute({ owner, computeMode, codespacesEnabled, call });

          if (owner === "codespace") {
            expect(route).toBe("codespace");
          } else if (owner === "needs_wake") {
            expect(route).toBe("wake");
          } else {
            const machine = call.kind === "bash" && call.needsMachine && computeMode === "codespace" && codespacesEnabled;
            expect(route).toBe(machine ? "wake" : "edge");
          }
        },
      ),
    );
  });

  it("for any sequence of edits, commands, stops, runner crashes and dashboard reads: each call is served by the side that holds the files, a wake happens only when a call needs the machine, and the delete route leaves nothing on either side", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("ci" as const, "codespace" as const), fc.array(actionArb, { minLength: 1, maxLength: 7 }), async (mode, actions) => {
        serial += 1;
        const repo = `qa/route-${serial}`;
        const workspaceId = `ws_route_${serial}`;
        const boot = new Boot(repo);
        await setComputeMode(repo, mode);
        await seedWorkspace(ORG, workspaceId, USER, repo);
        await env.DB.prepare(
          "INSERT INTO workspace (id, organization_id, user_id, repo_full_name, base_ref, base_sha, branch_name, status, dirty_files_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'main', ?, ?, 'active', 0, 1, 1)",
        )
          .bind(workspaceId, ORG, USER, repo, "1111111111111111111111111111111111111111", `devspace/${workspaceId}`)
          .run();

        // The model: what the workspace's files are, and who holds them.
        const files = new Map<string, string>(BASE_FILES);
        let heldBy: "edge" | "codespace" = "edge";
        let runnerAway = true;

        for (const action of actions) {
          const before = wakes;
          // A call that needs the files wakes a Codespace that holds them but is away.
          let expectWake = heldBy === "codespace" && runnerAway && action.kind !== "stop" && action.kind !== "crash" && action.kind !== "dashboard";

          switch (action.kind) {
            case "edgeWrite": {
              const result = await boot.during(() => callTool("write", { workspace_id: workspaceId, path: action.path, content: action.value }));
              expect(result.isError, result.text).toBe(false);
              files.set(action.path, action.value);
              break;
            }

            case "read": {
              const result = await boot.during(() => callTool("read", { workspace_id: workspaceId, path: action.path }));
              const expected = files.get(action.path);
              expect(result.isError).toBe(expected === undefined);

              if (expected !== undefined) {
                expect(result.text).toContain(`| ${expected.split("\n")[0]}`);
              }

              break;
            }

            case "machine": {
              const result = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command: `write ${action.path} ${action.value}` }));

              if (mode === "codespace") {
                expectWake ||= runnerAway;
                expect(result.isError, result.text).toBe(false);
                files.set(action.path, action.value);
                heldBy = "codespace";
              } else {
                // ci mode: the edge has no such command, and nothing woke.
                expect(result.isError).toBe(true);
              }

              break;
            }

            case "cheap": {
              const result = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command: "cat README.md" }));
              expect(result.isError, result.text).toBe(false);
              // Which side served it, by content rather than by the reply's first characters (a
              // one-time "[devspace] ..." notice may come first): only the fake runner prints the
              // line "ran: cat README.md", and only the edge prints README.md, whose content in this
              // model is never that line.
              const lines = result.text.split("\n");
              const servedByCodespace = lines.includes("ran: cat README.md");
              expect(servedByCodespace, result.text).toBe(heldBy === "codespace");

              if (!servedByCodespace) {
                expect(lines, result.text).toContain(files.get("README.md")?.split("\n")[0]);
              }

              break;
            }

            case "stop": {
              if (github.live(repo).length > 0) {
                const stopped = await runnerStub(USER, repo).stopNow({ userId: USER, repo, githubToken: "ghu_test_token" });
                expect(stopped.ok).toBe(true);
                // A connected runner syncs back first; a missing one leaves the workspace needs_wake.
                heldBy = runnerAway ? heldBy : "edge";
                runnerAway = true;
                boot.runner?.disconnect();
              }

              break;
            }

            case "crash": {
              // The runner dies and the Codespace stops without syncing back.
              const live = github.live(repo)[0];

              if (live && !runnerAway) {
                boot.runner?.restart();
                github.setState(live.name, "Shutdown");
                await settle();
                runnerAway = true;
              }

              break;
            }

            case "dashboard": {
              const [diff, status] = await Promise.all([api("GET", `/api/workspaces/${workspaceId}/diff`), api("GET", `/api/workspaces/${workspaceId}/status`)]);
              expect(diff.status).toBe(200);
              expect(status.status).toBe(200);
              // SAFETY: the diff route returns the edge diff plus the ownership fields.
              const body = (await diff.json()) as { filesHeldBy: string; codespaceHasNewerChanges: boolean; syncedAt: string | null };
              expect(body.codespaceHasNewerChanges).toBe(heldBy === "codespace");
              // Both dashboard views date the last sync-back the same way.
              // SAFETY: the status route returns the same ownership fields.
              expect(body.syncedAt).toBe(((await status.json()) as { syncedAt: string | null }).syncedAt);
              break;
            }
          }

          if (expectWake || (action.kind === "machine" && mode === "codespace" && runnerAway)) {
            runnerAway = false;
          }

          expect(wakes - before, `${action.kind} (${mode}, held by ${heldBy})`).toBe(expectWake ? 1 : 0);
        }

        if (mode === "ci") {
          expect(github.live(repo)).toEqual([]);
        }

        // Delete from the dashboard route, whatever state the workspace is in.
        const deleted = await api("DELETE", `/api/workspaces/${workspaceId}`);
        expect(deleted.status).toBe(200);
        await settle();

        const edge = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).getMetadata(ORG);
        expect(edge.ok).toBe(false);

        if (boot.runner) {
          // A runner that was away discards the worktree as soon as it is back: the next start brings it.
          if (!boot.runner.socket) {
            const started = await runnerStub(USER, repo).ensureStarted({ operationId: "op", userId: USER, repo, githubToken: "ghu_test_token", ref: "main" });
            expect(started.ok, started.ok ? "" : started.error).toBe(true);
            github.setState(boot.runner.codespaceName, "Available");
            expect(await boot.runner.connect()).toBe(101);
            await settle(20);
          }

          expect(boot.runner.worktrees.has(workspaceId)).toBe(false);
          const status = await runnerStub(USER, repo).getRunnerStatus();
          expect(status.ownedWorkspaces.map((entry) => entry.workspaceId)).not.toContain(workspaceId);
          boot.runner.disconnect();
        }
      }),
      { numRuns: 24, examples: [
          ["codespace", [{ kind: "machine", path: "a.txt", value: "v1" }, { kind: "stop" }]],
          // A runner crash, then a call: the Codespace serves it, after a one-time notice.
          ["codespace", [{ kind: "machine", path: "a.txt", value: "v1" }, { kind: "crash" }, { kind: "cheap" }]],
        ],
      },
    );
  }, 300_000);
});

describe("machine commands behind wrappers", () => {
  /**
   * Law, in Codespace mode: a command that runs a binary the edge lacks, directly or behind `env`,
   * `timeout`, `time`, `bash -c` or `sh -c`, runs in the Codespace; a command that only mentions one
   * in quoted text or arguments stays on the edge and wakes nothing; and no call ends in a CI redirect.
   */
  it("runs wrapped machine commands in the Codespace, never wakes for quoted text, and never answers with a CI redirect", async () => {
    const machine = fc.constantFrom("write a.txt wrapped", "./scripts/test.sh", "node script.mjs");

    const wrap = fc.constantFrom(
      (inner: string) => `env NODE_ENV=test ${inner}`,
      (inner: string) => `timeout 30 ${inner}`,
      (inner: string) => `time ${inner}`,
      (inner: string) => `bash -c '${inner}'`,
      (inner: string) => `sh -c "${inner}"`,
      (inner: string) => `bash -c 'cd . && ${inner}'`,
    );

    const quoted = fc.constantFrom("bash -c 'echo go'", "echo 'node x'", "grep -c 'write a.txt' README.md || true", "env FOO='node x' ls", "timeout 5 cat README.md", "sh -c \"echo cargo build\"");

    const caseArb = fc.oneof(
      fc.record({ command: fc.tuple(machine, wrap).map(([inner, wrapper]) => wrapper(inner)), needsMachine: fc.constant(true) }),
      fc.record({ command: quoted, needsMachine: fc.constant(false) }),
    );

    await fc.assert(
      fc.asyncProperty(caseArb, async ({ command, needsMachine }) => {
        serial += 1;
        const repo = `qa/wrap-${serial}`;
        const workspaceId = `ws_wrap_${serial}`;
        const boot = new Boot(repo);
        await setComputeMode(repo, "codespace");
        await seedWorkspace(ORG, workspaceId, USER, repo);
        const before = wakes;

        const result = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command }));

        expect(result.text, command).not.toContain("cannot run in the Edge VFS");
        expect(wakes - before, `${command}: wakes`).toBe(needsMachine ? 1 : 0);
        expect(result.text.startsWith("ran: "), `${command}: served by the Codespace\n${result.text}`).toBe(needsMachine);
        boot.runner?.disconnect();
      }),
      { numRuns: 16 },
    );
  }, 300_000);
});

describe("daily hours cap", () => {
  it("refuses a wake exactly when today's Codespace time has reached the cap", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 24 }), fc.integer({ min: 0, max: 26 * 3600 }), async (capHours, usedSeconds) => {
        serial += 1;
        const repo = `qa/cap-${serial}`;
        const stub = runnerStub(USER, repo);

        // Today's usage as the object would have recorded it, machine off.
        await stub.getRunnerStatus();
        await runInDurableObject(stub, async (_instance: RepoRunnerDO, state) => {
          const nowMs = Date.now();

          const record = {
            userId: USER,
            repo,
            codespaceName: null,
            lifecycle: "none",
            idleMs: 300_000,
            lastActivityAt: null,
            hello: null,
            runningSince: null,
            usageDay: new Date(nowMs).toISOString().slice(0, 10),
            secondsUsedToday: usedSeconds,
            execWindowStart: nowMs,
            execsInWindow: 0,
          };

          state.storage.sql.exec("INSERT OR REPLACE INTO runner_meta (key, value) VALUES ('state', ?)", JSON.stringify(record));
        });

        const before = wakes;
        const result = await stub.ensureStarted({ operationId: "op_cap", userId: USER, repo, githubToken: "ghu_test_token", ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json", dailyHoursCap: capHours });
        const refused = usedSeconds >= capHours * 3600;

        expect(result.ok).toBe(!refused);

        if (!result.ok) {
          expect(result.status).toBe(429);
          expect(result.error).toContain("resets at 00:00 UTC");
        }

        expect(wakes - before).toBe(refused ? 0 : 1);
      }),
      { numRuns: 40 },
    );
  });
});

/** A workspace the Codespace holds: opened on the edge, then handed in by a machine command. */
async function codespaceHeld(label: string): Promise<{ repo: string; workspaceId: string; boot: Boot }> {
  serial += 1;
  const repo = `qa/${label}-${serial}`;
  const workspaceId = `ws_${label.replaceAll("-", "_")}_${serial}`;
  const boot = new Boot(repo);
  await setComputeMode(repo, "codespace");
  await seedWorkspace(ORG, workspaceId, USER, repo);
  await env.DB.prepare(
    "INSERT INTO workspace (id, organization_id, user_id, repo_full_name, base_ref, base_sha, branch_name, status, dirty_files_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'main', ?, ?, 'active', 0, 1, 1)",
  )
    .bind(workspaceId, ORG, USER, repo, "1111111111111111111111111111111111111111", `devspace/${workspaceId}`)
    .run();
  const handed = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command: "write a.txt handed-in" }));
  expect(handed.isError, handed.text).toBe(false);

  return { repo, workspaceId, boot };
}

describe("what the model is told", () => {
  it("a partial sync-back names the file and why, once, in the next tool result, and the status route keeps it", async () => {
    const { repo, workspaceId, boot } = await codespaceHeld("partial");
    boot.runner?.write(workspaceId, "big.bin", "x");
    boot.runner?.skipPaths.add("big.bin");

    const stopped = await runnerStub(USER, repo).stopNow({ userId: USER, repo, githubToken: "ghu_test_token" });
    const entry = stopped.ok ? stopped.workspaces.find((item) => item.workspaceId === workspaceId) : undefined;
    expect(entry?.outcome).toBe("needs_wake");
    expect(entry?.reason).toContain("big.bin");

    const status = await api("GET", `/api/workspaces/${workspaceId}/status`);
    // SAFETY: the status route returns the ownership block.
    const body = (await status.json()) as { ownership: { reason: string; unsynced: Array<{ path: string; reason: string }> } };
    expect(body.ownership.reason).toContain("big.bin");
    expect(body.ownership.unsynced.map((file) => file.path)).toEqual(["big.bin"]);

    const first = await boot.during(() => callTool("read", { workspace_id: workspaceId, path: "a.txt" }));
    expect(first.text).toContain("could not sync every change back: big.bin (larger than the 1 MiB file limit");
    const second = await boot.during(() => callTool("read", { workspace_id: workspaceId, path: "a.txt" }));
    expect(second.text).not.toContain("could not sync");
  });

  it("a Codespace deleted outside DevSpace: the next tool result says its changes since the last sync are gone, once", async () => {
    const { repo, workspaceId, boot } = await codespaceHeld("deleted");
    boot.runner?.write(workspaceId, "only-there.txt", "lost");
    const name = github.live(repo)[0]?.name ?? "";
    boot.runner?.disconnect();
    github.codespaces.delete(name);

    const next = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command: "write c.txt after" }));
    expect(next.text).toContain("deleted outside DevSpace");
    expect(next.text).toContain("Last sync from it: never");
    // The replacement is created with DevSpace's devcontainer, or no runner could ever start in it.
    expect(github.live(repo).map((codespace) => codespace.devcontainerPath)).toEqual([".devcontainer/devspace/devcontainer.json"]);
    const after = await boot.during(() => callTool("read", { workspace_id: workspaceId, path: "c.txt" }));
    expect(after.text).not.toContain("deleted outside DevSpace");
    expect(after.text).toContain("| after");
  });
});

describe("a start requested while GitHub is still stopping the Codespace", () => {
  it("becomes a start within the same call once the stop finishes", async () => {
    const { repo, workspaceId, boot } = await codespaceHeld("stopping");
    await runnerStub(USER, repo).stopNow({ userId: USER, repo, githubToken: "ghu_test_token" });
    boot.runner?.disconnect();
    const name = github.live(repo)[0]?.name ?? "";
    github.setState(name, "ShuttingDown");
    // The call arrives mid-stop; GitHub finishes the stop half a second later.
    boot.finishStopsAt = Date.now() + 500;

    const result = await boot.during(() => callTool("bash", { workspace_id: workspaceId, command: "write d.txt ran" }));
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain("ran: write d.txt ran");
  }, 60_000);
});

describe("open_workspace in Codespace mode", () => {
  it("does not claim an Edge VFS environment, and shows AGENTS.md from the side holding the files", async () => {
    const { repo, workspaceId, boot } = await codespaceHeld("open");
    boot.runner?.write(workspaceId, "AGENTS.md", "codespace agents\n");

    const opened = await callTool("open_workspace", { repo, workspace_id: workspaceId });
    expect(opened.isError, opened.text).toBe(false);
    expect(opened.text).not.toContain("Cloudflare Edge VFS (no local node_modules");
    expect(opened.text).toContain("codespace agents");
  });
});
