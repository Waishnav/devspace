import { env } from "cloudflare:workers";
import type { AuthenticatedPrincipal } from "@devspace/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setCodespacesPortForTests } from "../src/codespaces-port.ts";
import { createDevSpaceMcpServer } from "../src/mcp-server.ts";
import { FakeGitHub, FakeRunner, runnerStub, seedUser, seedWorkspace, settle, waitConnected, type TestUser } from "./runner-fixtures.ts";

const ORG = "org_shared";
const REPO = "Waishnav/devspace-test-env";
const WS = "ws_shared_creator";
const SECRET_FILE = "notes/creator-only.txt";
const SECRET = "creator-secret-7f3a";
const AGENTS = "creator-agents-9c1d";
const OUTPUT = "creator-output-4e2b";

const github = new FakeGitHub();

async function client(principal: AuthenticatedPrincipal): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createDevSpaceMcpServer(env, principal).connect(serverSide);
  const mcp = new Client({ name: "test-host", version: "1.0.0" });
  await mcp.connect(clientSide);

  return mcp;
}

type ToolArgs = Readonly<Record<string, string | ReadonlyArray<{ readonly old_text: string; readonly new_text: string }>>>;

async function call(mcp: Client, name: string, args: ToolArgs): Promise<string> {
  const result = await mcp.callTool({ name, arguments: args });
  // SAFETY: every DevSpace tool answers with text content only.
  const content = result.content as Array<{ readonly text: string }>;

  return content.map((part) => part.text).join("\n");
}

function principal(user: TestUser): AuthenticatedPrincipal {
  return { userId: user.userId, organizationId: ORG, role: "member", githubLogin: user.userId, githubToken: user.appToken };
}

let creator: TestUser;
let teammate: TestUser;
let runner: FakeRunner;
let execId: string;

beforeAll(async () => {
  github.install();
  creator = await seedUser(github, "user_shared_creator", 8101);
  teammate = await seedUser(github, "user_shared_teammate", 8102);
  await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, 'shared', 'shared', 1)").bind(ORG).run();

  // The creator's workspace is in the creator's running Codespace, with a finished command in it.
  const stub = runnerStub(creator.userId, REPO);
  const started = await stub.ensureStarted({ operationId: "op", userId: creator.userId, repo: REPO, githubToken: creator.appToken, ref: "main", devcontainerPath: ".devcontainer/devspace/devcontainer.json" });

  if (!started.ok) {
    throw new Error(started.error);
  }

  github.setState(started.codespaceName, "Available");
  runner = new FakeRunner(started.codespaceName, REPO, creator.codespaceToken);
  expect(await runner.connect()).toBe(101);
  await waitConnected(stub);
  await seedWorkspace(ORG, WS, creator.userId, REPO);
  expect((await stub.handoffIn({ operationId: "op", userId: creator.userId, repo: REPO, organizationId: ORG, workspaceId: WS })).ok).toBe(true);
  runner.write(WS, SECRET_FILE, `${SECRET}\n`);
  runner.write(WS, "AGENTS.md", `${AGENTS}\n`);
  const held = await stub.exec({ organizationId: ORG, workspaceId: WS, userId: creator.userId, command: "hold" });

  if (!held.ok) {
    throw new Error(held.error);
  }

  execId = held.execId;
  runner.finish(execId, `${OUTPUT}\n`);
  await settle();
});

afterAll(() => {
  setCodespacesPortForTests(null);
});

/**
 * Law, over every tool and both members of a shared organization: only the member who opened a
 * workspace may use its Codespace. A teammate's call never returns anything from the creator's
 * Codespace (files, AGENTS.md, command output), never sends it a frame, and never moves its idle
 * deadline; the creator's same calls do reach it.
 */
describe("a teammate and the creator's Codespace", () => {
  it("never reads through it or keeps it awake, through any tool", async () => {
    const mcp = await client(principal(teammate));
    const stub = runnerStub(creator.userId, REPO);
    const before = await stub.getRunnerStatus();
    const framesBefore = runner.framesReceived;

    const calls: Array<[string, ToolArgs]> = [
      ["open_workspace", { repo: REPO, workspace_id: WS }],
      ["read", { workspace_id: WS, path: SECRET_FILE }],
      ["read", { workspace_id: WS, path: "AGENTS.md" }],
      ["write", { workspace_id: WS, path: "src/a.ts", content: "teammate" }],
      ["edit", { workspace_id: WS, path: "src/a.ts", edits: [{ old_text: "a", new_text: "b" }] }],
      ["bash", { workspace_id: WS, command: `cat ${SECRET_FILE}` }],
      ["bash", { workspace_id: WS, command: "node -e 1" }],
      ["bash", { workspace_id: WS, command: `devspace exec --resume ${execId}` }],
      ["show_changes", { workspace_id: WS }],
    ];

    for (const [tool, args] of calls) {
      const text = await call(mcp, tool, args);
      const label = `${tool} ${JSON.stringify(args)}`;

      for (const secret of [SECRET, AGENTS, OUTPUT]) {
        expect(text, `${label} leaked ${secret}`).not.toContain(secret);
      }

      expect(runner.framesReceived, `${label} reached the Codespace`).toBe(framesBefore);
      const after = await stub.getRunnerStatus();
      expect(after.lastActivityAt, `${label} counted as activity`).toBe(before.lastActivityAt);
      expect(after.idleStopAt, `${label} moved the idle deadline`).toBe(before.idleStopAt);
    }

    expect(runner.read(WS, "src/a.ts")).not.toBe("teammate");
  });

  it("serves the creator's same calls from it", async () => {
    const mcp = await client(principal(creator));

    expect(await call(mcp, "bash", { workspace_id: WS, command: `devspace exec --resume ${execId}` })).toContain(OUTPUT);
    expect(await call(mcp, "read", { workspace_id: WS, path: SECRET_FILE })).toContain(SECRET);
    expect(await call(mcp, "open_workspace", { repo: REPO, workspace_id: WS })).toContain(AGENTS);
  });
});
