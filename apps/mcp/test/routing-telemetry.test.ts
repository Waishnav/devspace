import { env, exports } from "cloudflare:workers";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

// The dev-token principal (see resolvePrincipal).
const ORG = "org_local_dev";
const DEV_TOKEN = "dev-test-token-123";

// Appears in arguments of every call; it must never reach an event.
const MARKER = "zq9marker";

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

async function seed(workspaceId: string) {
  const result = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: "user_local_dev",
    repo: "wyomlabs/telemetry-fixture",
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
      { numRuns: 12 },
    );
  });
});
