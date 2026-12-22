import { DEFAULT_REPO_COMPUTE_CONFIG, HEAVY_BINARY_VERIFY_LINE, MAX_VERIFY_RUNS_PER_ORG_PER_DAY } from "@devspace/core";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CONTRACT_INSTRUCTIONS, contractLinks, describeCapabilities, wallFor, type WorkspaceComputeState } from "../src/agent-contract.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

// Runs in the `agent-contract` project: DEVSPACE_AGENT_CONTRACT=true, Codespaces enabled.
const ORG = "org_local_dev";
const DEV_TOKEN = "dev-test-token-123";
const REPO = "wyomlabs/contract-fixture";

const WORKFLOW = `name: devspace-verify
on:
  workflow_dispatch:
    inputs:
      target: { default: all }
      command: { default: "" }
`;

type ToolArgs = Readonly<Record<string, string>>;

/** JSON-RPC params for the three methods these tests send. */
type RpcParams =
  | { readonly protocolVersion: string; readonly capabilities: Readonly<Record<string, never>>; readonly clientInfo: { readonly name: string; readonly version: string } }
  | { readonly name: string; readonly arguments: ToolArgs }
  | Readonly<Record<string, never>>;

let rpcId = 0;

type RpcResult = z.infer<typeof RpcResult>;

const RpcResult = z.object({
  result: z
    .object({
      instructions: z.string().optional(),
      isError: z.boolean().optional(),
      content: z.array(z.object({ text: z.string() })).optional(),
    })
    .optional(),
});

const LogLine = z.looseObject({ event: z.string().optional(), arm: z.string().optional() });

async function rpc(method: string, params: RpcParams): Promise<RpcResult> {
  rpcId += 1;

  const response = await exports.default.fetch("https://mcp.devspace.test/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${DEV_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });

  const body = await response.text();
  // The SDK answers as an SSE stream or as JSON.
  const json = body.includes("data: ") ? (body.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6) : body;

  return RpcResult.parse(JSON.parse(json));
}

async function seed(workspaceId: string, withWorkflow: boolean) {
  const stub = env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId));

  const result = await stub.hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: "user_local_dev",
    repo: REPO,
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    skippedFilesCount: 0,
    files: [{ path: "src/app.ts", content: "export const app = 1;\n" }, ...(withWorkflow ? [{ path: ".github/workflows/devspace-verify.yml", content: WORKFLOW }] : [])],
  });

  if (!result.ok) {
    throw new Error(result.error);
  }

  const meta = await stub.getMetadata(ORG);

  if (!meta.ok) {
    throw new Error(meta.error);
  }

  // The repository has no settings row: the defaults apply.
  const state: WorkspaceComputeState = {
    computeMode: DEFAULT_REPO_COMPUTE_CONFIG.computeMode,
    codespacesEnabled: true,
    hasVerifyWorkflow: meta.metadata.setupState.hasDevspaceWorkflow,
    supportsVerifyCommand: meta.metadata.setupState.supportsVerifyCommand,
    allowVerifyCommand: DEFAULT_REPO_COMPUTE_CONFIG.allowVerifyCommand,
    codespace: "none",
    idleMinutes: DEFAULT_REPO_COMPUTE_CONFIG.codespaceIdleMinutes,
    verifyRunsPerDay: MAX_VERIFY_RUNS_PER_ORG_PER_DAY,
  };

  expect(state.hasVerifyWorkflow).toBe(withWorkflow);

  return state;
}

const textOf = (result: RpcResult) => (result.result?.content ?? []).map((part) => part.text);

describe("agent-facing contract switched on", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends the instructions when a host connects", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    expect(init.result?.instructions).toBe(CONTRACT_INSTRUCTIONS);
  });

  for (const withWorkflow of [true, false]) {
    it(`open_workspace states what the workspace can do, and a machine command meets the wall (${withWorkflow ? "CI workflow" : "no CI workflow"})`, async () => {
      const workspaceId = `ws_contract_${withWorkflow ? "ci" : "none"}`;
      const state = await seed(workspaceId, withWorkflow);
      const links = contractLinks(env);
      const events: Array<z.infer<typeof LogLine>> = [];
      const log = console.log.bind(console);

      vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
        try {
          events.push(LogLine.parse(JSON.parse(String(parts[0]))));
        } catch {
          log(...parts);
        }
      });

      const opened = textOf(await rpc("tools/call", { name: "open_workspace", arguments: { repo: REPO, workspace_id: workspaceId } })).join("\n");

      expect(opened).toContain(describeCapabilities(state, links));
      // The old one-line environment note would contradict the capability block.
      expect(opened).not.toContain("Environment: Cloudflare Edge VFS");

      const ran = await rpc("tools/call", { name: "bash", arguments: { workspace_id: workspaceId, command: "npm test" } });

      expect(ran.result?.isError).toBe(true);
      expect(textOf(ran).at(-1)).toBe(wallFor(state, links, "machine_command"));
      // One consistent message: CI is suggested only where a CI workflow exists.
      expect(textOf(ran).slice(0, -1).join("\n").includes(HEAVY_BINARY_VERIFY_LINE)).toBe(withWorkflow);
      expect(textOf(ran)[0]).toContain('"npm" cannot run');

      // A cheap command meets no wall.
      expect(textOf(await rpc("tools/call", { name: "bash", arguments: { workspace_id: workspaceId, command: "ls" } }))).toHaveLength(1);

      const calls = events.filter((event) => event.event === "tool.call");

      expect(calls.length).toBe(3);
      expect(calls.every((event) => event.arm === "contract")).toBe(true);
    });
  }
});
