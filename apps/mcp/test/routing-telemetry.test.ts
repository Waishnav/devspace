import { env, exports } from "cloudflare:workers";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { setCodespacesPortForTests } from "../src/codespaces-port.ts";
import { FakeGitHub, migrateD1 } from "./runner-fixtures.ts";
import { tryExecuteWorkerCommand } from "../src/worker-commands.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

// The dev-token principal (see resolvePrincipal).
const ORG = "org_local_dev";
const DEV_TOKEN = "dev-test-token-123";

// Appears in arguments, paths, flag names, command names and verify targets; it must
// never reach an event. `+` is outside the label alphabet, so no label rule admits it.
const MARKER = "zq9+marker";

type ToolArgs = Readonly<Record<string, string>>;

type Expected = { readonly class: string; readonly binary?: string; readonly family?: string; readonly form?: string };

interface CallSpec {
  readonly tool: string;
  readonly args: (workspaceId: string) => ToolArgs;
  readonly expected: Expected;
  readonly mutates: boolean;
}

const bash = (command: string, expected: Expected, mutates = false): CallSpec => ({
  tool: "bash",
  args: (workspaceId) => ({ workspace_id: workspaceId, command }),
  expected,
  mutates,
});

const CALLS: ReadonlyArray<CallSpec> = [
  { tool: "read", args: (id) => ({ workspace_id: id, path: "src/app.ts" }), expected: { class: "edge" }, mutates: false },
  { tool: "read", args: (id) => ({ workspace_id: id, path: `${MARKER}.ts` }), expected: { class: "edge" }, mutates: false },
  { tool: "show_changes", args: (id) => ({ workspace_id: id }), expected: { class: "edge" }, mutates: false },
  bash(`rg ${MARKER} src`, { class: "edge" }),
  bash(`cat src/app.ts | rg -c ${MARKER}`, { class: "edge" }),
  bash("devspace status", { class: "edge" }),
  bash(`rg -U ${MARKER} src`, { class: "unsupported", family: "rg", form: "rg -U" }),
  bash(`git grep ${MARKER}`, { class: "unsupported", family: "git", form: "git grep" }),
  bash(`git show HEAD:${MARKER}.ts`, { class: "unsupported", family: "git", form: "git show <ref>:<path>" }),
  bash(`gh pr view 1 --json ${MARKER}`, { class: "unsupported", family: "gh", form: "gh --json" }),
  bash(`echo ${MARKER} && gh api repos/x/y --jq .${MARKER}`, { class: "unsupported", family: "gh", form: "gh api --jq" }),
  bash(`pnpm test ${MARKER}`, { class: "machine_needed", binary: "pnpm" }),
  // A call that needs a machine is machine_needed whatever else it ran into.
  bash(`git grep ${MARKER}; tsc --noEmit ${MARKER}`, { class: "machine_needed", binary: "tsc" }),
  bash("devspace verify typecheck", { class: "verify" }),
  bash(`devspace verify ${MARKER}`, { class: "verify" }),
  // Unknown flag names are text the caller chose: logged as a fixed label.
  bash(`rg --${MARKER}=1 x src`, { class: "unsupported", family: "rg", form: "rg <unknown flag>" }),
  bash(`git log --${MARKER}=1`, { class: "unsupported", family: "git", form: "git log <unknown flag>" }),
  // A binary the edge shell does not have needs a machine, listed or not.
  bash("node -e 1", { class: "machine_needed", binary: "node" }),
  bash(`ls src && eslint ${MARKER}`, { class: "machine_needed", binary: "eslint" }),
  bash(`${MARKER} --version`, { class: "machine_needed", binary: "<other>" }),
  // A missing script path stays an ordinary error.
  bash(`./${MARKER}.sh`, { class: "edge" }),
  {
    tool: "write",
    args: (id) => ({ workspace_id: id, path: "src/new.ts", content: `export const v = "${MARKER}";\n` }),
    expected: { class: "edge" },
    mutates: true,
  },
];

/** The documented `tool.call` fields; `strict` rejects anything else, such as a command line. */
const ToolCallEvent = z
  .object({
    timestamp: z.string(),
    origin: z.literal("mcp"),
    event: z.literal("tool.call"),
    organizationId: z.string(),
    workspaceId: z.string().optional(),
    tool: z.string(),
    class: z.enum(["edge", "machine_needed", "unsupported", "verify"]),
    binary: z.string().optional(),
    family: z.enum(["git", "gh", "rg"]).optional(),
    form: z.string().optional(),
    isError: z.boolean(),
    elapsedMs: z.number(),
    servedBy: z.enum(["edge", "codespace"]).optional(),
    runner: z.string().optional(),
    waitingForMachine: z.boolean().optional(),
    arm: z.enum(["contract", "baseline"]),
  })
  .strict();

type ToolCallEvent = z.infer<typeof ToolCallEvent>;

let rpcId = 0;

async function callTool(name: string, args: ToolArgs) {
  rpcId += 1;

  const response = await exports.default.fetch("https://mcp.devspace.test/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${DEV_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } }),
  });

  expect(response.status).toBe(200);
  await response.text();
}

async function seed(workspaceId: string, repo = "wyomlabs/telemetry-fixture") {
  const result = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: "user_local_dev",
    repo,
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    skippedFilesCount: 0,
    files: [{ path: "src/app.ts", content: `export const app = "${MARKER}";\n` }],
  });

  expect(result.ok).toBe(true);
}

async function updatedAt(workspaceId: string): Promise<string> {
  const meta = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).getMetadata(ORG);

  if (!meta.ok) {
    throw new Error(meta.error);
  }

  return meta.metadata.updatedAt;
}

function captureRoutingEvents() {
  const events: ToolCallEvent[] = [];
  const lines: string[] = [];
  const original = console.log.bind(console);

  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    const line = z.string().safeParse(parts[0]);

    if (parts.length === 1 && line.success && line.data.includes('"event":"tool.call"')) {
      lines.push(line.data);
      // Throws on any undocumented field, failing the law.
      events.push(ToolCallEvent.parse(JSON.parse(line.data)));

      return;
    }

    original(...parts);
  });

  return { events, lines };

}

describe("routing telemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies every tool call exactly once and in order, without command lines, and read-only calls write nothing", async () => {
    let run = 0;

    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: CALLS.length - 1 }), { minLength: 1, maxLength: 8 }), async (picks) => {
        run += 1;
        const workspaceId = `ws_tel_${run}`;
        await seed(workspaceId);

        const before = await updatedAt(workspaceId);
        const { events, lines } = captureRoutingEvents();
        const sequence = picks.map((pick) => CALLS[pick] ?? CALLS[0]!);

        for (const spec of sequence) {
          await callTool(spec.tool, spec.args(workspaceId));
        }

        vi.restoreAllMocks();

        expect(
          events.map((event) => ({
            tool: event.tool,
            workspaceId: event.workspaceId,
            class: event.class,
            binary: event.binary,
            family: event.family,
            form: event.form,
          })),
        ).toEqual(
          sequence.map((spec) => ({
            tool: spec.tool,
            workspaceId,
            class: spec.expected.class,
            binary: spec.expected.binary,
            family: spec.expected.family,
            form: spec.expected.form,
          })),
        );

        for (const line of lines) {
          expect(line).not.toContain(MARKER);
        }

        if (!sequence.some((spec) => spec.mutates)) {
          expect(await updatedAt(workspaceId)).toBe(before);
        }
      }),
      // The first run covers every call kind once, in order.
      { numRuns: 12, examples: [[CALLS.map((_, index) => index)]] },
    );
  });

  it("carries no caller text on the Codespace-routed path either", async () => {
    const repo = "wyomlabs/telemetry-codespace";
    const workspaceId = "ws_tel_codespace";
    await seed(workspaceId, repo);
    await migrateD1();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, 'dev', 'dev', 1)").bind(ORG).run();
    await env.DB.prepare("INSERT INTO repo (id, organization_id, full_name, compute_mode, created_at, updated_at) VALUES ('repo_tel_cs', ?, ?, 'codespace', 1, 1)")
      .bind(ORG, repo)
      .run();
    // GitHub refuses every call: each command is routed to the Codespace and stops at the wake.
    new FakeGitHub().install();

    const cases: Array<{ readonly command: string; readonly binary: string }> = [
      { command: `${MARKER} --version`, binary: "<other>" },
      { command: `env X=1 ./${MARKER}.sh`, binary: "<other>" },
      { command: `timeout 30 ${MARKER}`, binary: "<other>" },
      { command: `node ${MARKER}.mjs`, binary: "node" },
      { command: `bash -c 'pnpm test ${MARKER}'`, binary: "pnpm" },
    ];

    try {
      for (const { command, binary } of cases) {
        const { events, lines } = captureRoutingEvents();
        await callTool("bash", { workspace_id: workspaceId, command });
        vi.restoreAllMocks();

        expect(events).toHaveLength(1);
        expect({ class: events[0]?.class, binary: events[0]?.binary, servedBy: events[0]?.servedBy }, command).toEqual({ class: "machine_needed", binary, servedBy: "codespace" });

        for (const line of lines) {
          expect(line).not.toContain(MARKER);
        }
      }
    } finally {
      setCodespacesPortForTests(null);
    }
  });

  it("logs a verify target only as a plain label", async () => {
    const workspaceId = "ws_tel_verify";
    await seed(workspaceId);

    const lines: string[] = [];
    const original = console.log.bind(console);

    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      const line = z.string().safeParse(parts[0]);

      if (line.success && line.data.includes('"event":"verify.')) {
        lines.push(line.data);

        return;
      }

      original(...parts);
    });

    // GitHub is unreachable: the run starts, then fails to push its shadow ref.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 503 }));

    for (const target of [MARKER, "typecheck"]) {
      await tryExecuteWorkerCommand({
        env,
        principal: { userId: "user_local_dev", organizationId: ORG, role: "owner", githubLogin: "dev", githubToken: "ghu_fake" },
        workspaceId,
        stub: env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)),
        command: `devspace verify '${target}'`,
        operationId: "op_verify",
      });
    }

    vi.restoreAllMocks();

    const started = lines.flatMap((line) => {
      const parsed = z.object({ event: z.literal("verify.started"), target: z.string() }).safeParse(JSON.parse(line));

      return parsed.success ? [parsed.data.target] : [];
    });

    expect(started).toEqual(["<other>", "typecheck"]);

    for (const line of lines) {
      expect(line).not.toContain(MARKER);
    }
  });

  it("classifies a command as machine_needed exactly when a step runs a binary the edge shell lacks", async () => {
    const workspaceId = "ws_tel_machine";
    await seed(workspaceId);

    // Steps that succeed, so every later step of a chain still runs.
    const provided = fc
      .constantFrom("echo hi", "ls src", "cat src/app.ts", "wc -l src/app.ts", "true", "rg -c app src")
      .map((command) => ({ command, missingBinary: null }));

    const missing = fc
      .oneof(
        fc.constantFrom("node -e 1", "make build", "eslint src", "deno run x.ts", "ruby -v", "java -version"),
        fc.stringMatching(/^[a-z][a-z0-9_-]{2,10}$/).map((name) => `zz${name} --flag`),
      )
      .map((command) => ({ command, missingBinary: command.split(" ")[0] ?? null }));

    const step = fc.oneof({ arbitrary: provided, weight: 3 }, { arbitrary: missing, weight: 1 });

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 4 }), fc.constantFrom(" ; ", " && ", " | "), async (steps, joiner) => {
        const firstMissing = steps.find((item) => item.missingBinary !== null)?.missingBinary ?? null;
        const { events } = captureRoutingEvents();

        await callTool("bash", { workspace_id: workspaceId, command: steps.map((item) => item.command).join(joiner) });
        vi.restoreAllMocks();

        expect(events).toHaveLength(1);

        const [event] = events;

        if (firstMissing === null) {
          expect(event?.class).not.toBe("machine_needed");
        } else {
          expect({ class: event?.class, binary: event?.binary }).toEqual({ class: "machine_needed", binary: firstMissing });
        }
      }),
      { numRuns: 25 },
    );
  });
});
