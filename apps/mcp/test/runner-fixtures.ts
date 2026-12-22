import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import {
  encodeRunnerFrame,
  GitHubApiError,
  parseServerFrame,
  RUNNER_PROTOCOL_VERSION,
  type RunnerErrorCode,
  type RunnerResultBody,
  type RunnerToServerFrame,
  type ServerToRunnerFrame,
} from "@devspace/core";
import type { Codespace, CodespacesClient, CodespaceState } from "@devspace/github";
import { Effect } from "effect";
import { setCodespacesPortForTests, type CodespacesPort } from "../src/codespaces-port.ts";
import { buildRepoRunnerKey } from "../src/repo-runner-rpc.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

export const BASE_SHA = "1111111111111111111111111111111111111111";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 2));

// ---------------------------------------------------------------------------
// A model of GitHub: tokens, users, and their Codespaces.
// ---------------------------------------------------------------------------

interface ModelCodespace {
  codespace: Codespace;
  readonly ownerGithubId: number;
}

export class FakeGitHub {
  readonly codespaces = new Map<string, ModelCodespace>();
  /** Any token GitHub accepts (an app user token or a Codespace's GITHUB_TOKEN) -> GitHub user id. */
  readonly tokens = new Map<string, number>();
  /** A Codespace's token reaches only its own repository; a token not listed reaches every repository its user can push to. */
  readonly tokenRepo = new Map<string, string>();
  /** Runs once, before GitHub performs the next stop or delete: lets a test interleave calls with it. */
  beforeStop: (() => Promise<void>) | null = null;
  beforeDelete: (() => Promise<void>) | null = null;
  /** How many of the next stop requests GitHub fails with a 502; every stop request is counted. */
  failStops = 0;
  stopRequests = 0;
  private serial = 0;

  install(): void {
    setCodespacesPortForTests(this.port());
  }

  /** Codespaces that exist (not deleted) for a repository, as GitHub would list them. */
  live(repo?: string): Codespace[] {
    return [...this.codespaces.values()].flatMap((entry) =>
      !repo || entry.codespace.repoFullName.toLowerCase() === repo.toLowerCase() ? [entry.codespace] : [],
    );
  }

  setState(name: string, state: CodespaceState): void {
    const entry = this.codespaces.get(name);

    if (entry) {
      entry.codespace = { ...entry.codespace, state };
    }
  }

  port(): CodespacesPort {
    return {
      githubUserIdForToken: async (token) => {
        await tick();

        return this.tokens.get(token) ?? null;
      },
      canPushTo: async (token, repo) => {
        await tick();
        const scope = this.tokenRepo.get(token);

        return this.tokens.has(token) && (scope === undefined || scope.toLowerCase() === repo.toLowerCase());
      },
      client: (token) => this.client(token),
    };
  }

  private hooked<A>(which: "beforeStop" | "beforeDelete", effect: Effect.Effect<A, GitHubApiError>): Effect.Effect<A, GitHubApiError> {
    return Effect.flatMap(
      Effect.promise(async () => {
        const hook = this[which];
        this[which] = null;
        await hook?.();
      }),
      () => effect,
    );
  }

  private client(token: string): CodespacesClient {
    const call = <A>(operation: string, body: (owner: number) => A): Effect.Effect<A, GitHubApiError> =>
      Effect.tryPromise({
        try: async () => {
          await tick();
          const owner = this.tokens.get(token);

          if (owner === undefined) {
            throw new GitHubApiError({ operation, status: 401, message: "Bad credentials" });
          }

          return body(owner);
        },
        catch: (err) => (err instanceof GitHubApiError ? err : new GitHubApiError({ operation, message: String(err) })),
      });

    const own = (operation: string, owner: number, name: string): ModelCodespace => {
      const entry = this.codespaces.get(name);

      if (!entry || entry.ownerGithubId !== owner) {
        throw new GitHubApiError({ operation, status: 404, message: "Not Found" });
      }

      return entry;
    };

    return {
      listRepoCodespaces: (repo) =>
        call("listRepoCodespaces", (owner) =>
          [...this.codespaces.values()].flatMap((entry) =>
            entry.ownerGithubId === owner && entry.codespace.repoFullName.toLowerCase() === repo.toLowerCase() ? [entry.codespace] : [],
          ),
        ),
      createRepoCodespace: (input) =>
        call("createRepoCodespace", (owner) => {
          this.serial += 1;
          const name = `cs-${this.serial}-${Math.random().toString(36).slice(2, 8)}`;

          const codespace: Codespace = {
            name,
            displayName: input.displayName ?? null,
            state: "Starting",
            repoFullName: input.repo,
            ref: input.ref,
            machine: input.machine,
            devcontainerPath: input.devcontainerPath ?? null,
            idleTimeoutMinutes: input.idleTimeoutMinutes,
            retentionPeriodMinutes: input.retentionPeriodMinutes,
            webUrl: `https://github.com/codespaces/${name}`,
            createdAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          };

          this.codespaces.set(name, { codespace, ownerGithubId: owner });

          return codespace;
        }),
      getCodespace: (name) => call("getCodespace", (owner) => own("getCodespace", owner, name).codespace),
      startCodespace: (name) =>
        call("startCodespace", (owner) => {
          const entry = own("startCodespace", owner, name);
          entry.codespace = { ...entry.codespace, state: "Starting" };

          return entry.codespace;
        }),
      stopCodespace: (name) =>
        this.hooked("beforeStop", call("stopCodespace", (owner) => {
          this.stopRequests += 1;

          if (this.failStops > 0) {
            this.failStops -= 1;
            throw new GitHubApiError({ operation: "stopCodespace", status: 502, message: "Bad Gateway" });
          }

          const entry = own("stopCodespace", owner, name);
          entry.codespace = { ...entry.codespace, state: "Shutdown" };

          return entry.codespace;
        })),
      deleteCodespace: (name) =>
        this.hooked("beforeDelete", call("deleteCodespace", (owner) => {
          own("deleteCodespace", owner, name);
          this.codespaces.delete(name);
        })),
      setUserCodespaceSecret: () => Effect.fail(new GitHubApiError({ operation: "setUserCodespaceSecret", status: 403, message: "not modelled" })),
      deleteUserCodespaceSecret: () => Effect.fail(new GitHubApiError({ operation: "deleteUserCodespaceSecret", status: 403, message: "not modelled" })),
    };
  }
}

// ---------------------------------------------------------------------------
// D1 and WorkspaceDO seeding
// ---------------------------------------------------------------------------

let migrated: Promise<void> | null = null;

export function migrateD1(): Promise<void> {
  migrated ??= applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

  return migrated;
}

export interface TestUser {
  readonly userId: string;
  readonly githubId: number;
  /** The DevSpace app user token stored at sign-in. */
  readonly appToken: string;
  /** What GitHub puts in each of this user's Codespaces as GITHUB_TOKEN. */
  readonly codespaceToken: string;
}

export async function seedUser(github: FakeGitHub, userId: string, githubId: number): Promise<TestUser> {
  await migrateD1();
  const now = Date.now();
  const user: TestUser = { userId, githubId, appToken: `ghu_app_${userId}`, codespaceToken: `ghs_cs_${userId}` };

  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)").bind(
      userId,
      userId,
      `${userId}@example.test`,
      now,
      now,
    ),
    env.DB.prepare(
      "INSERT OR IGNORE INTO account (id, account_id, provider_id, user_id, access_token, created_at, updated_at) VALUES (?, ?, 'github', ?, ?, ?, ?)",
    ).bind(`acc_${userId}`, String(githubId), userId, user.appToken, now, now),
  ]);
  github.tokens.set(user.appToken, githubId);
  github.tokens.set(user.codespaceToken, githubId);

  return user;
}

export function runnerStub(userId: string, repo: string) {
  return env.REPO_RUNNER_DO.getByName(buildRepoRunnerKey(userId, repo));
}

export function workspaceStub(organizationId: string, workspaceId: string) {
  return env.WORKSPACE_DO.getByName(buildWorkspaceDoName(organizationId, workspaceId));
}

const BASE_FILE_ENTRIES = {
  "README.md": "# fixture\n",
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
};

/** The repository's files at BASE_SHA, as both sides see them at the start. */
export const BASE_FILES: ReadonlyMap<string, string> = new Map(Object.entries(BASE_FILE_ENTRIES));

export async function seedWorkspace(organizationId: string, workspaceId: string, userId: string, repo: string): Promise<void> {
  const result = await workspaceStub(organizationId, workspaceId).hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId,
    userId,
    repo,
    baseRef: "main",
    baseSha: BASE_SHA,
    skippedFilesCount: 0,
    files: [...BASE_FILES].map(([path, content]) => ({ path, content })),
  });

  if (!result.ok) {
    throw new Error(`seedWorkspace failed: ${result.error}`);
  }
}

// ---------------------------------------------------------------------------
// A fake devspace-runner: an in-memory worktree pool that keeps the real
// runner's contract (docs and packages/runner), driven over the real route.
// ---------------------------------------------------------------------------

type Files = Map<string, string>;

interface Worktree {
  baseSha: string;
  baseline: Files;
  files: Files;
  /** What the edge is known to hold: the baseline or the last acknowledged handoff_out. */
  synced: Files;
  /** The edge acknowledged taking the workspace back; only then may the pool remove it. */
  released: boolean;
  /** The last complete report, waiting for its acknowledgement. */
  reported: { readonly tree: string; readonly files: Files } | null;
  lastUsedAt: number;
}

/** A stable identifier for exact content, standing in for the runner's git tree hash. */
function treeOf(files: Files): string {
  const text = JSON.stringify([...files].sort(([left], [right]) => (left < right ? -1 : 1)));
  let hash = 0x811c9dc5;

  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }

  return `${hash.toString(16).padStart(8, "0")}${text.length.toString(16).padStart(8, "0")}`;
}

interface FakeExec {
  readonly workspaceId: string;
  output: string;
  result: Extract<RunnerToServerFrame, { type: "exec_result" }> | null;
}

function sameFiles(left: Files, right: Files): boolean {
  if (left.size !== right.size) {
    return false;
  }

  for (const [path, content] of left) {
    if (right.get(path) !== content) {
      return false;
    }
  }

  return true;
}

export class FakeRunner {
  /** The Codespace's disk: survives disconnects, restarts and stops. */
  readonly worktrees = new Map<string, Worktree>();
  /** Process memory: lost on restart. */
  private execs = new Map<string, FakeExec>();
  /** How many times each execId was actually run. */
  readonly runs = new Map<string, number>();
  /** handoff_in frames that arrived for a worktree holding unsynced work (always refused). */
  unsyncedHandoffIns = 0;
  /** Paths the next handoff_out reports as skipped instead of carrying. */
  readonly skipPaths = new Set<string>();
  failHandoffOut = false;
  /** Runs once, before the next handoff_in is answered: lets a test interleave an edge edit. */
  beforeHandoffInReply: (() => Promise<void>) | null = null;
  /** Runs once, after the next handoff_out is captured and before it is answered: a reply in flight. */
  beforeHandoffOutReply: (() => Promise<void>) | null = null;
  /** Runs once, before the next handoff_ack is answered: the edge already applied that sync-back. */
  beforeAckReply: (() => Promise<void>) | null = null;
  socket: WebSocket | null = null;
  shutdownReceived = 0;
  /** Every frame the server sent, heartbeats aside: what reached the Codespace at all. */
  framesReceived = 0;

  constructor(
    readonly codespaceName: string,
    readonly repository: string,
    private readonly token: string,
  ) {}

  /** Dials `/api/runner/ws` like the daemon. Resolves with the HTTP status of the upgrade. */
  async connect(options: { token?: string; codespaceName?: string; hello?: boolean } = {}): Promise<number> {
    const response = await exports.default.fetch(
      new Request("https://mcp.devspace.test/api/runner/ws", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${options.token ?? this.token}`,
          "X-Codespace-Name": options.codespaceName ?? this.codespaceName,
        },
      }),
    );

    if (response.status !== 101 || !response.webSocket) {
      return response.status;
    }

    const socket = response.webSocket;
    socket.accept();
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (!(event.data instanceof ArrayBuffer)) {
        this.handle(event.data);
      }
    });
    socket.addEventListener("close", () => {
      if (this.socket === socket) {
        this.socket = null;
      }
    });

    if (options.hello ?? true) {
      this.sendHello();
    }

    return 101;
  }

  sendHello(): void {
    this.send({
      type: "hello",
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerVersion: "test",
      codespaceName: this.codespaceName,
      repository: this.repository,
      worktrees: [...this.worktrees.entries()].map(([workspaceId, worktree]) => ({
        workspaceId,
        baseSha: worktree.baseSha,
        handedOut: sameFiles(worktree.files, worktree.synced),
        lastUsedAt: worktree.lastUsedAt,
      })),
      runningExecIds: [...this.execs.entries()].flatMap(([id, exec]) => (exec.result ? [] : [id])),
    });
  }

  /** Sends any text, valid frame or not, as the runner would put it on the wire. */
  sendRaw(text: string): void {
    this.socket?.send(text);
  }

  disconnect(): void {
    this.socket?.close(1000, "test disconnect");
    this.socket = null;
  }

  /** The daemon process restarts: commands and their output are gone, worktrees stay. */
  restart(): void {
    this.disconnect();
    this.execs = new Map();
  }

  /**
   * The pool making room (LRU): every worktree the runner counts as synced and not busy
   * is removed from disk. Returns what was removed, with its content at that moment.
   */
  prune(): Array<{ readonly workspaceId: string; readonly files: ReadonlyMap<string, string> }> {
    const removed: Array<{ workspaceId: string; files: ReadonlyMap<string, string> }> = [];

    for (const [workspaceId, worktree] of this.worktrees) {
      const busy = [...this.execs.values()].some((exec) => exec.workspaceId === workspaceId && !exec.result);

      if (!busy && worktree.released && sameFiles(worktree.files, worktree.synced)) {
        removed.push({ workspaceId, files: new Map(worktree.files) });
        this.worktrees.delete(workspaceId);
      }
    }

    return removed;
  }

  /** An agent command edits the worktree directly. */
  write(workspaceId: string, path: string, content: string | null): void {
    const worktree = this.worktrees.get(workspaceId);

    if (!worktree) {
      throw new Error(`no worktree for ${workspaceId}`);
    }

    if (content === null) {
      worktree.files.delete(path);
    } else {
      worktree.files.set(path, content);
    }
  }

  read(workspaceId: string, path: string): string | null {
    return this.worktrees.get(workspaceId)?.files.get(path) ?? null;
  }

  /** Finishes a `hold` command with some output. */
  finish(execId: string, output: string, exitCode = 0): void {
    const exec = this.execs.get(execId);

    if (!exec || exec.result) {
      return;
    }

    this.emitOutput(execId, exec, output);
    this.complete(execId, exec, exitCode);
  }

  private send(frame: RunnerToServerFrame): void {
    this.socket?.send(encodeRunnerFrame(frame));
  }

  private reply(id: string, body: RunnerResultBody): void {
    this.send({ type: "result", id, ok: true, body });
  }

  private refuse(id: string, code: RunnerErrorCode, message: string): void {
    this.send({ type: "result", id, ok: false, error: { code, message } });
  }

  private handle(raw: string): void {
    const parsed = parseServerFrame(raw);

    if (!parsed.ok) {
      throw new Error(`the server sent an invalid frame: ${parsed.error}`);
    }

    this.dispatch(parsed.frame);
  }

  private dispatch(frame: ServerToRunnerFrame): void {
    if (frame.type !== "ping" && frame.type !== "pong") {
      this.framesReceived += 1;
    }

    switch (frame.type) {
      case "handoff_in": {
        const existing = this.worktrees.get(frame.workspaceId);
        const target: Files = new Map(BASE_FILES);

        for (const file of frame.files) {
          if (file.content === null) {
            target.delete(file.path);
          } else {
            target.set(file.path, file.content);
          }
        }

        if (existing && !sameFiles(existing.files, existing.synced) && !sameFiles(existing.files, target)) {
          this.unsyncedHandoffIns += 1;
          this.refuse(frame.id, "unsynced_changes", "the worktree holds changes no handoff_out has carried");

          return;
        }

        this.worktrees.set(frame.workspaceId, {
          baseSha: frame.baseSha,
          baseline: new Map(target),
          files: new Map(target),
          synced: new Map(target),
          released: false,
          reported: null,
          lastUsedAt: Date.now(),
        });
        const answer = () => this.reply(frame.id, { kind: "handoff_in", workspaceId: frame.workspaceId, created: !existing, applied: frame.files.length });
        const hook = this.beforeHandoffInReply;
        this.beforeHandoffInReply = null;

        if (hook) {
          void hook().then(answer);
        } else {
          answer();
        }

        return;
      }

      case "handoff_out": {
        const worktree = this.worktrees.get(frame.workspaceId);

        if (!worktree) {
          this.refuse(frame.id, "unknown_workspace", "no worktree");

          return;
        }

        if (this.failHandoffOut) {
          this.refuse(frame.id, "git_failed", "simulated git failure");

          return;
        }

        const files: Array<{ path: string; change: "added" | "modified" | "deleted"; content: string | null }> = [];
        const skipped: Array<{ path: string; change: "added" | "modified" | "deleted"; reason: "file_too_large" }> = [];
        const paths = new Set([...worktree.baseline.keys(), ...worktree.files.keys()]);

        for (const path of [...paths].sort()) {
          const before = worktree.baseline.get(path);
          const after = worktree.files.get(path);

          if (before === after) {
            continue;
          }

          const change = before === undefined ? "added" : after === undefined ? "deleted" : "modified";

          if (this.skipPaths.has(path)) {
            skipped.push({ path, change, reason: "file_too_large" });
          } else {
            files.push({ path, change, content: after ?? null });
          }
        }

        // Reporting moves nothing; only a matching handoff_ack does.
        const tree = treeOf(worktree.files);
        worktree.reported = skipped.length === 0 ? { tree, files: new Map(worktree.files) } : null;

        const report = () =>
          this.reply(frame.id, {
            kind: "handoff_out",
            workspaceId: frame.workspaceId,
            baseSha: worktree.baseSha,
            files,
            skipped,
            totalBytes: files.reduce((sum, file) => sum + (file.content?.length ?? 0), 0),
            tree,
          });

        const late = this.beforeHandoffOutReply;
        this.beforeHandoffOutReply = null;

        if (late) {
          void late().then(report);
        } else {
          report();
        }

        return;
      }

      case "handoff_ack": {
        const worktree = this.worktrees.get(frame.workspaceId);
        const released = worktree?.reported?.tree === frame.tree;

        if (worktree?.reported && released) {
          worktree.synced = worktree.reported.files;
          worktree.released = true;
          worktree.reported = null;
        }

        const ack = () => this.reply(frame.id, { kind: "handoff_ack", workspaceId: frame.workspaceId, released });
        const hook = this.beforeAckReply;
        this.beforeAckReply = null;

        if (hook) {
          void hook().then(ack);
        } else {
          ack();
        }

        return;
      }

      case "file_op": {
        const worktree = this.worktrees.get(frame.workspaceId);

        if (!worktree) {
          this.refuse(frame.id, "unknown_workspace", "no worktree");

          return;
        }

        const op = frame.operation;

        if (op.op === "read") {
          const content = worktree.files.get(op.path);

          if (content === undefined) {
            this.refuse(frame.id, "not_found", `${op.path} not found`);
          } else {
            this.reply(frame.id, { kind: "read", path: op.path, content, bytes: content.length });
          }
        } else if (op.op === "write") {
          worktree.files.set(op.path, op.content);
          this.reply(frame.id, { kind: "write", path: op.path, bytes: op.content.length });
        } else {
          this.refuse(frame.id, "internal", `${op.op} is not modelled`);
        }

        return;
      }

      case "exec_request": {
        const known = this.execs.get(frame.execId);

        if (!known && frame.resumeOnly) {
          this.refuse(frame.id, "not_found", `Unknown exec "${frame.execId}".`);

          return;
        }

        if (!this.worktrees.has(frame.workspaceId)) {
          this.refuse(frame.id, "unknown_workspace", "no worktree");

          return;
        }

        this.reply(frame.id, { kind: "exec_started", execId: frame.execId, resumed: known !== undefined });

        if (known) {
          // Replay from the requested offset, then the result if it finished.
          const from = frame.fromOffset ?? 0;

          if (known.output.length > from) {
            this.send({ type: "exec_output", execId: frame.execId, stream: "stdout", offset: from, data: known.output.slice(from) });
          }

          if (known.result) {
            this.send(known.result);
          }

          return;
        }

        const exec: FakeExec = { workspaceId: frame.workspaceId, output: "", result: null };
        this.execs.set(frame.execId, exec);
        this.runs.set(frame.execId, (this.runs.get(frame.execId) ?? 0) + 1);
        const [verb, path, ...rest] = frame.command.split(" ");

        if (verb === "hold") {
          return;
        }

        if (verb === "write" && path) {
          this.write(frame.workspaceId, path, rest.join(" "));
        }

        this.emitOutput(frame.execId, exec, `ran: ${frame.command}\n`);
        this.complete(frame.execId, exec, 0);

        return;
      }

      case "cancel": {
        const exec = this.execs.get(frame.execId);

        if (exec && !exec.result) {
          exec.result = { type: "exec_result", execId: frame.execId, reason: "cancelled", exitCode: null, signal: "SIGTERM", durationMs: 1, outputBytes: exec.output.length, droppedBytes: 0 };
          this.send(exec.result);
        }

        return;
      }

      case "discard_worktree": {
        // The workspace was deleted: its worktree goes, synced or not, and its commands stop.
        for (const [execId, exec] of this.execs) {
          if (exec.workspaceId === frame.workspaceId) {
            this.execs.delete(execId);
          }
        }

        const removed = this.worktrees.delete(frame.workspaceId);
        this.reply(frame.id, { kind: "discard_worktree", workspaceId: frame.workspaceId, removed });

        return;
      }

      case "shutdown":
        this.shutdownReceived += 1;

        return;
      case "ping":
      case "pong":
        return;
    }
  }

  private emitOutput(execId: string, exec: FakeExec, data: string): void {
    const offset = exec.output.length;
    exec.output += data;
    this.send({ type: "exec_output", execId, stream: "stdout", offset, data });
  }

  private complete(execId: string, exec: FakeExec, exitCode: number): void {
    exec.result = { type: "exec_result", execId, reason: "exited", exitCode, signal: null, durationMs: 5, outputBytes: exec.output.length, droppedBytes: 0 };
    this.send(exec.result);
  }
}

/** Lets queued WebSocket messages on both ends be processed. */
export async function settle(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits (bounded) until the runner DO reports a connected runner. */
export async function waitConnected(stub: ReturnType<typeof runnerStub>, expected = true): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await stub.getRunnerStatus();

    if (status.connected === expected) {
      return;
    }

    await settle(1);
  }

  throw new Error(`runner never became ${expected ? "connected" : "disconnected"}`);
}
