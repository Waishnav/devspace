import { env, exports } from "cloudflare:workers";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

/**
 * With DEVSPACE_AGENT_CONTRACT unset, every MCP response is byte-for-byte what it was before the
 * contract existed. The golden file was recorded by running this same test on the commit before
 * the contract (34d7f9e2); the call sequences are generated from a fixed seed so both runs replay
 * the same ones. Calls that would leave the isolate (GitHub) are not generated.
 */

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

type ToolArgs = Readonly<Record<string, string | ReadonlyArray<{ readonly old_text: string; readonly new_text: string }>>>;

/** JSON-RPC params for the three methods these tests send. */
type RpcParams =
  | { readonly protocolVersion: string; readonly capabilities: Readonly<Record<string, never>>; readonly clientInfo: { readonly name: string; readonly version: string } }
  | { readonly name: string; readonly arguments: ToolArgs }
  | Readonly<Record<string, never>>;

type Call = { readonly tool: string; readonly args: ToolArgs };

const callArb: fc.Arbitrary<(workspaceId: string) => Call> = fc.oneof(
  fc.constant((id: string) => ({ tool: "open_workspace", args: { repo: REPO, workspace_id: id } })),
  fc.constantFrom("src/app.ts", "README.md", "missing.ts").map((path) => (id: string) => ({ tool: "read", args: { workspace_id: id, path } })),
  fc.constantFrom("src/app.ts", "src/new.ts").map((path) => (id: string) => ({ tool: "write", args: { workspace_id: id, path, content: `export const v = "${path}";\n` } })),
  fc.constant((id: string) => ({ tool: "edit", args: { workspace_id: id, path: "README.md", edits: [{ old_text: "fixture", new_text: "fixture!" }] } })),
  fc
    .constantFrom("ls", "rg app src", "cat src/app.ts | wc -l", "git status", "git diff", "npm test", "pnpm vitest run", "node -e 1", "echo hi && tsc --noEmit", "devspace status", "devspace verify --resume nope", "devspace bogus")
    .map((command) => (id: string) => ({ tool: "bash", args: { workspace_id: id, command } })),
  fc.constant((id: string) => ({ tool: "show_changes", args: { workspace_id: id } })),
);

const sequenceArb = fc.record({
  withWorkflow: fc.boolean(),
  calls: fc.array(callArb, { minLength: 1, maxLength: 8 }),
});

let rpcId = 0;

async function rpc(method: string, params: RpcParams): Promise<{ status: number; body: string }> {
  rpcId += 1;

  const response = await exports.default.fetch("https://mcp.devspace.test/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${DEV_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  });

  return { status: response.status, body: await response.text() };
}

async function seed(workspaceId: string, withWorkflow: boolean): Promise<void> {
  const files = [
    { path: "src/app.ts", content: 'export const app = "fixture";\n' },
    { path: "README.md", content: "# fixture\n" },
    ...(withWorkflow ? [{ path: ".github/workflows/devspace-verify.yml", content: WORKFLOW }] : []),
  ];

  const result = await env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId)).hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: "user_local_dev",
    repo: REPO,
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    skippedFilesCount: 0,
    files,
  });

  expect(result.ok).toBe(true);
}

describe("agent-facing contract switched off", () => {
  it("answers generated call sequences exactly as before the contract existed", async () => {
    const transcript: Array<{ request: string; status: number; body: string }> = [];

    const record = async (label: string, method: string, params: RpcParams) => {
      const { status, body } = await rpc(method, params);


      transcript.push({ request: label, status, body });
    };

    await record("initialize", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "golden", version: "1" } });
    await record("tools/list", "tools/list", {});

    const sequences = fc.sample(sequenceArb, { seed: 20261222, numRuns: 30 });

    for (const [index, sequence] of sequences.entries()) {
      const workspaceId = `ws_golden_${index}`;
      await seed(workspaceId, sequence.withWorkflow);

      for (const make of sequence.calls) {
        const call = make(workspaceId);
        await record(`${call.tool} ${JSON.stringify(call.args)}`, "tools/call", { name: call.tool, arguments: call.args });
      }
    }

    await expect(JSON.stringify(transcript, null, 2)).toMatchFileSnapshot("./__golden__/agent-contract-off.json");
  });
});
