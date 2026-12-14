import { isJsonString, isJsonNumber, isObjectValue, optionalFields } from "./json-value.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import type { WireInput, JsonObject } from "./json-value.js";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  AgentProviderExecutionError,
  AgentProviderProtocolError,
  AgentProviderUnavailableError,
  captureAgentProviderResult,
} from "./local-agent-errors.js";
import { bindLocalAgentAbort, localAgentCancelledError } from "./local-agent-cancellation.js";
import { summarizeToolInput, type LocalAgentActivityEvent } from "./local-agent-events.js";
import { removeDevspaceNodeModulesBinFromPath } from "./local-agent-path.js";
import { terminateProcessTree } from "./process-platform.js";
import { DEVSPACE_VERSION } from "./version.js";
import type {
  LocalAgentDriver,
  LocalAgentRunCallbacks,
  LocalAgentRunInput,
  LocalAgentRunResult,
  LocalAgentRuntime,
  LocalAgentRuntimeContext,
  LocalAgentWriteMode,
  LocalAgentModel,
} from "./local-agent-runtime.js";

export interface ResolvedCodexCommand {
  executable: string;
  version?: string;
}

export type CodexCommandResolver = (env: NodeJS.ProcessEnv) => ResolvedCodexCommand | undefined;

export function codexCommandEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;

  if (env.CODEX_COMMAND) return next;

  if (next.PATH) next.PATH = removeDevspaceNodeModulesBinFromPath(next.PATH);

  return next;
}

export function resolveCodexCommand(env: NodeJS.ProcessEnv = process.env): ResolvedCodexCommand | undefined {
  const command = env.CODEX_COMMAND ?? "codex";
  const probeEnv = codexCommandEnvironment(env);

  for (const candidate of commandCandidates(command, probeEnv)) {
    const result = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      env: probeEnv,
      windowsHide: true,
      timeout: 5_000,
      shell: usesWindowsCommandShell(candidate),
    });

    const code = result.error && "code" in result.error ? result.error.code : undefined;

    if (code === "ENOENT") continue;

    if (result.error || result.status !== 0) continue;

    return { executable: candidate, version: parseCodexVersion(result.stdout) };
  }

  return undefined;
}

export function isCodexAppServerSupported(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const result = spawnSync(command, ["app-server", "--help"], {
    encoding: "utf8",
    env: codexCommandEnvironment(env),
    windowsHide: true,
    timeout: 5_000,
    shell: usesWindowsCommandShell(command),
  });

  return result.error === undefined && result.status === 0;
}

export function parseCodexVersion(output: string | undefined): string | undefined {
  const match = output?.trim().match(/v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/);

  return match?.[1];
}

export interface CodexAppServerRuntimeOptions {
  command: string;
  env: NodeJS.ProcessEnv;
  version?: string;
}

const CODEX_LIST_MODELS_TIMEOUT_MS = 30_000;

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class CodexAppServerRuntime implements LocalAgentRuntime {
  readonly provider = "codex" as const;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rpc: CodexAppServerRpc;
  private alive = true;
  private closePromise?: Promise<void>;

  constructor(private readonly options: CodexAppServerRuntimeOptions) {
    this.child = spawn(options.command, ["app-server"], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      shell: usesWindowsCommandShell(options.command),
    });
    this.rpc = new CodexAppServerRpc(this.child, options.version);
    this.child.once("exit", (code, signal) => {
      this.alive = false;
      this.rpc.fail(new Error(
        `codex app-server exited with ${signal ? `signal ${signal}` : `code ${code ?? 1}`}.`,
      ));
    });
    this.child.once("error", (error) => {
      this.alive = false;
      this.rpc.fail(error);
    });
  }

  async initialize(): Promise<void> {
    await this.rpc.request("initialize", {
      clientInfo: { name: "devspace", title: "DevSpace", version: DEVSPACE_VERSION },
      capabilities: {},
    });
    this.rpc.notify("initialized");
  }

  async listModels(): Promise<LocalAgentModel[]> {
    const pages: WireInput[] = [];
    let cursor: string | undefined;

    do {
      // Bounded so a stalled app-server cannot stall `devspace agents models` for every provider.
      const page = await withDeadline(
        this.rpc.request("model/list", optionalFields(cursor ? { cursor } : undefined)),
        CODEX_LIST_MODELS_TIMEOUT_MS,
        `Codex app-server did not answer model/list within ${CODEX_LIST_MODELS_TIMEOUT_MS / 1000}s.`,
      );

      pages.push(page);
      cursor = readString(page, "nextCursor");
    } while (cursor && pages.length < 20);

    return codexModelsFromPages(pages);
  }

  async run(input: LocalAgentRunInput, callbacks?: LocalAgentRunCallbacks) {
    return captureAgentProviderResult({
      provider: this.provider,
      operation: "run",
      run: async (): Promise<LocalAgentRunResult> => {
        if (!this.isAlive()) {
          throw new AgentProviderUnavailableError({
            code: "PROVIDER_UNAVAILABLE",
            provider: this.provider,
            operation: "run",
            retryable: true,
            message: "Codex app-server is not running.",
          });
        }

        const threadResponse = await this.rpc.request(
          input.providerSessionId ? "thread/resume" : "thread/start",
          threadParams(input),
        );

        const threadId = readString(asRecord(threadResponse)?.thread, "id");

        if (!threadId) {
          throw new AgentProviderProtocolError({
            code: "PROVIDER_PROTOCOL_ERROR",
            provider: this.provider,
            operation: "open_thread",
            retryable: false,
            cause: threadResponse,
            message: "Codex app-server did not return a thread id.",
          });
        }

        await callbacks?.onSessionId?.(threadId);

        if (input.signal?.aborted) throw localAgentCancelledError(this.provider, "run");
        let completed: CodexTurnResult;

        try {
          completed = await this.rpc.runTurn(threadId, turnParams(input, threadId), input.signal, callbacks?.onEvent);
        } catch (cause) {
          if (input.signal?.aborted) throw localAgentCancelledError(this.provider, "run", cause);
          throw cause;
        }

        if (input.signal?.aborted) throw localAgentCancelledError(this.provider, "run");
        const parsed = parseCompletedTurn(completed.event.params, completed.items);

        if (parsed.failure) {
          throw new AgentProviderExecutionError({
            code: "PROVIDER_EXECUTION_ERROR",
            provider: this.provider,
            operation: "run",
            retryable: false,
            cause: new Error(parsed.failure),
            message: "Codex agent turn failed.",
          });
        }

        if (!parsed.finalResponse.trim()) {
          throw new AgentProviderProtocolError({
            code: "PROVIDER_PROTOCOL_ERROR",
            provider: this.provider,
            operation: "run",
            retryable: false,
            cause: completed.event.params,
            message: "Codex did not return a final assistant response.",
          });
        }

        return {
          provider: this.provider,
          providerSessionId: threadId,
          finalResponse: parsed.finalResponse.trim(),
          items: parsed.items,
        };
      },
    });
  }

  async releaseSession(providerSessionId: string): Promise<void> {
    if (!this.alive) return;

    try {
      await this.rpc.request("thread/unsubscribe", { threadId: providerSessionId });
    } catch {
      // Unsubscribe is an optimization; persisted thread identity remains valid.
    }
  }

  isAlive(): boolean {
    return this.alive && !this.child.killed && this.child.exitCode === null;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.alive = false;
      this.rpc.fail(new Error("codex app-server closed."));

      if (!this.child.stdin.destroyed) this.child.stdin.end();

      if (this.child.exitCode === null) {
        terminateProcessTree(this.child, "SIGTERM", process.platform !== "win32");

        if (!await waitForProcessExit(this.child, 1_000)) {
          terminateProcessTree(this.child, "SIGKILL", process.platform !== "win32");
        }
      }
    })();

    return this.closePromise;
  }
}

async function waitForProcessExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null) return true;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);

    timer.unref();

    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };

    child.once("exit", onExit);
  });
}

export class CodexLocalAgentDriver implements LocalAgentDriver {
  readonly provider = "codex" as const;
  readonly providerInstanceId = "codex";
  readonly runtimePolicy = { scope: "instance", idleTimeoutMs: 5 * 60_000 } as const;
  readonly capabilities = {
    sessions: { resume: true, close: false },
    turns: { interrupt: true, streaming: true },
    configuration: { modelOverride: true, effortOverride: true },
    permissions: { enforcement: "native" },
    mcp: { supported: true },
  } as const;

  private commandResolved = false;
  private resolvedCommand?: ResolvedCodexCommand;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly commandResolver: CodexCommandResolver = resolveCodexCommand,
  ) {}

  async createRuntime(_context: LocalAgentRuntimeContext) {
    return captureAgentProviderResult({
      provider: this.provider,
      operation: "create_runtime",
      run: async (): Promise<LocalAgentRuntime> => {
        const command = this.resolveCommand();

        if (!command) {
          throw new AgentProviderUnavailableError({
            code: "PROVIDER_UNAVAILABLE",
            provider: this.provider,
            operation: "create_runtime",
            retryable: false,
            message: "Codex executable was not found.",
          });
        }

        if (!isCodexAppServerSupported(command.executable, this.env)) {
          throw new AgentProviderUnavailableError({
            code: "PROVIDER_UNAVAILABLE",
            provider: this.provider,
            operation: "create_runtime",
            retryable: false,
            message: "Installed Codex does not support app-server.",
          });
        }

        const runtime = new CodexAppServerRuntime({
          command: command.executable,
          env: codexCommandEnvironment(this.env),
          version: command.version,
        });

        try {
          await runtime.initialize();

          return runtime;
        } catch (cause) {
          await runtime.close();
          throw new AgentProviderProtocolError({
            code: "PROVIDER_PROTOCOL_ERROR",
            provider: this.provider,
            operation: "create_runtime",
            retryable: true,
            cause: codexAppServerError(errorMessage(cause), command.version),
            message: "Codex app-server initialization failed.",
          });
        }
      },
    });
  }

  async listModels(_workspaceRoot: string) {
    const runtime = await this.createRuntime({ agentId: "models", providerInstanceId: this.providerInstanceId, provider: this.provider, workspaceRoot: _workspaceRoot });

    if (runtime.isErr()) return runtime;

    return captureAgentProviderResult({
      provider: this.provider,
      operation: "list_models",
      run: async () => {
        try {
          // SAFETY: createRuntime only ever returns a CodexAppServerRuntime.
          return await unsafeNarrow<CodexAppServerRuntime>(runtime.value).listModels();
        } finally {
          await runtime.value.close();
        }
      },
    });
  }

  private resolveCommand(): ResolvedCodexCommand | undefined {
    if (!this.commandResolved) {
      this.resolvedCommand = this.commandResolver(this.env);
      this.commandResolved = true;
    }

    return this.resolvedCommand;
  }
}

const MAX_TURN_ITEMS = 10_000;
const MAX_STDERR_BYTES = 32 * 1024;

interface CodexEvent {
  method: string;
  params?: WireInput;
}

interface CodexTurnResult {
  event: CodexEvent;
  items: WireInput[];
}

interface CodexTurnAccumulator {
  threadId: string;
  turnId?: string;
  items: WireInput[];
  onEvent?: (event: LocalAgentActivityEvent) => void;
  completed?: CodexEvent;
  resolve: (result: CodexTurnResult) => void;
  reject: (error: Error) => void;
}

class CodexAppServerRpc {
  private readonly pending = new Map<string, {
    resolve: (value: WireInput) => void;
    reject: (error: Error) => void;
  }>();
  private readonly turns = new Map<string, CodexTurnAccumulator>();
  private nextId = 1;
  private fatalError?: Error;
  private buffer = "";
  private stderr = "";

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly version?: string,
  ) {
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.handleLine(line));
    child.stdin.on("error", (error) => this.fail(error));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = appendTail(this.stderr, chunk.toString("utf8"), MAX_STDERR_BYTES);
    });
  }

  request(method: string, params?: WireInput): Promise<WireInput> {
    if (this.fatalError) return Promise.reject(this.fatalError);
    const id = String(this.nextId++);

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, ...optionalFields(params === undefined ? undefined : { params }) });
    });
  }

  notify(method: string, params?: WireInput): void {
    this.write({ method, ...optionalFields(params === undefined ? undefined : { params }) });
  }

  async runTurn(
    threadId: string,
    params: WireInput,
    signal?: AbortSignal,
    onEvent?: (event: LocalAgentActivityEvent) => void,
  ): Promise<CodexTurnResult> {
    if (this.fatalError) throw this.fatalError;

    if (this.turns.has(threadId)) throw new Error(`Codex thread ${threadId} already has an active turn.`);
    let resolveTurn!: (result: CodexTurnResult) => void;
    let rejectTurn!: (error: Error) => void;

    const completion = new Promise<CodexTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const turn: CodexTurnAccumulator = {
      threadId,
      items: [],
      onEvent,
      resolve: resolveTurn,
      reject: rejectTurn,
    };

    this.turns.set(threadId, turn);

    const removeAbort = bindLocalAgentAbort(signal, async () => {
      if (!turn.turnId) return;
      await this.request("turn/interrupt", { threadId, turnId: turn.turnId });
    });

    try {
      const response = await this.request("turn/start", params);
      turn.turnId = readString(asRecord(response)?.turn, "id");

      if (signal?.aborted && turn.turnId) {
        // A failed interrupt must not report the turn as stopped: keep waiting for the
        // provider's terminal event; the manager bounds how long stop waits for it.
        await this.request("turn/interrupt", { threadId, turnId: turn.turnId }).catch(() => undefined);
      }

      if (turn.completed) return { event: turn.completed, items: turn.items };

      return await completion;
    } finally {
      removeAbort();

      if (this.turns.get(threadId) === turn) this.turns.delete(threadId);
    }
  }

  fail(error: Error): void {
    if (this.fatalError) return;
    this.fatalError = new Error(`${error.message}${this.stderr.trim() ? `\n${this.stderr.trim()}` : ""}${this.version ? `\ncodex version: ${this.version}` : ""}`);

    for (const pending of this.pending.values()) pending.reject(this.fatalError);

    for (const turn of this.turns.values()) turn.reject(this.fatalError);
    this.pending.clear();
    this.turns.clear();
  }

  private write(message: JsonObject): void {
    if (this.fatalError) throw this.fatalError;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    this.buffer += line;
    const trimmed = this.buffer.trim();
    this.buffer = "";

    if (!trimmed) return;
    let message: JsonObject;

    try {
      // SAFETY: The surrounding checks or construction already match this type.
      message = JSON.parse(trimmed) as JsonObject;
    } catch {
      this.fail(new Error("codex app-server emitted malformed JSON."));

      return;
    }

    const id = isJsonString(message.id) || isJsonNumber(message.id) ? String(message.id) : undefined;
    const method = isJsonString(message.method) ? message.method : undefined;

    if (id && !method) {
      const pending = this.pending.get(id);

      if (!pending) return;
      this.pending.delete(id);

      if (message.error !== undefined) pending.reject(new Error(protocolErrorText(message.error)));
      else pending.resolve(message.result);

      return;
    }

    if (id && method) {
      this.write({ id: message.id, error: { code: -32601, message: `Unsupported app-server request: ${method}` } });

      return;
    }

    if (!method) return;
    const event = { method, params: message.params };
    const turn = this.findTurn(event);

    if (!turn) return;
    const params = asRecord(event.params);

    if (params?.item !== undefined && turnMatchesEvent(turn, event)) {
      turn.items.push(params.item);

      if (turn.items.length > MAX_TURN_ITEMS) turn.items.shift();

      if (turn.onEvent) reportCodexActivity(event.method, params.item, turn.onEvent);
    }

    if (event.method !== "turn/completed" || !turnMatchesEvent(turn, event)) return;
    turn.completed = event;
    turn.resolve({ event, items: turn.items.slice() });
  }

  private findTurn(event: CodexEvent): CodexTurnAccumulator | undefined {
    const params = asRecord(event.params);
    const threadId = isJsonString(params?.threadId) ? params.threadId : undefined;

    const turnId = isJsonString(params?.turnId)
      ? params.turnId
      : readString(asRecord(params?.turn), "id");

    if (threadId) return this.turns.get(threadId);

    if (!turnId) return undefined;

    return Array.from(this.turns.values()).find((turn) => turn.turnId === turnId);
  }
}

export function reportCodexActivity(
  method: string,
  item: WireInput,
  onEvent: (event: LocalAgentActivityEvent) => void,
): void {
  if (method !== "item/started" && method !== "item/completed") return;
  const record = asRecord(item);

  if (!record) return;

  if (record.type === "agentMessage" || record.type === "agent_message") {
    if (method === "item/completed" && isJsonString(record.text)) onEvent({ type: "message", text: record.text });

    return;
  }

  const tool = codexTool(record);

  if (!tool) return;

  if (method === "item/started") {
    onEvent({ type: "tool_started", ...tool });

    return;
  }

  const failed = record.status === "failed" || record.status === "declined";
  onEvent({ type: "tool_completed", ...tool, status: failed ? "failed" : "completed" });
}

function codexTool(item: JsonObject): { tool: string; summary?: string } | undefined {
  switch (item.type) {
    case "commandExecution":
      return { tool: "shell", summary: summarizeToolInput(item) };
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((change) => readString(change, "path")).filter(Boolean);

      return { tool: "edit", ...optionalFields(paths.length > 0 ? { summary: paths.join(", ") } : undefined) };
    }

    case "mcpToolCall": {
      const server = directString(item.server);
      const name = directString(item.tool) ?? "tool";

      return { tool: server ? `${server}.${name}` : name, summary: summarizeToolInput(item.arguments) };
    }

    case "webSearch":
      return { tool: "web_search", summary: summarizeToolInput(item) };
    default:
      return undefined;
  }
}

function threadParams(input: LocalAgentRunInput): JsonObject {
  return {
    ...optionalFields(input.providerSessionId ? { threadId: input.providerSessionId } : undefined),
    cwd: input.workspaceRoot,
    approvalPolicy: "never",
    sandbox: sandboxFor(input.writeMode),
    ...optionalFields(input.model ? { model: input.model } : undefined),
  };
}

function turnParams(input: LocalAgentRunInput, threadId: string): JsonObject {
  return {
    threadId,
    input: [{ type: "text", text: input.prompt }],
    approvalPolicy: "never",
    sandboxPolicy: sandboxPolicyFor(input.writeMode),
    ...optionalFields(input.model ? { model: input.model } : undefined),
    ...optionalFields(input.effort ? { effort: input.effort } : undefined),
  };
}

export function sandboxFor(writeMode: LocalAgentWriteMode | undefined): string {
  switch (writeMode) {
    case "allowed": return "workspace-write";
    case "full_access": return "danger-full-access";
    case "read_only":
    case undefined: return "read-only";
  }
}

function sandboxPolicyFor(writeMode: LocalAgentWriteMode | undefined) {
  switch (writeMode) {
    case "allowed": return { type: "workspaceWrite", networkAccess: true };
    case "full_access": return { type: "dangerFullAccess" };
    case "read_only":
    case undefined: return { type: "readOnly" };
  }
}

function parseCompletedTurn(params: WireInput, items: WireInput[]) {
  const turn = asRecord(asRecord(params)?.turn);
  const turnItems = turn?.items;
  const completedItems = (Array.isArray(turnItems) && turnItems.length > 0 ? turnItems : items).slice(-MAX_TURN_ITEMS);
  let finalResponse = "";

  for (const item of completedItems) {
    const record = asRecord(item);

    if (!record) continue;
    const type = record.type;

    if ((type === "agentMessage" || type === "agent_message") && isJsonString(record.text)) {
      finalResponse = record.text;
    }
  }

  const status = turn?.status;
  const error = asRecord(turn?.error);

  const failure = status === "failed"
    ? directString(error?.message) ?? "Codex turn failed."
    : undefined;

  return { finalResponse, items: completedItems, failure };
}

export function codexAppServerError(message: string, version?: string, stderr?: string): Error {
  return new Error([
    message,
    version ? `codex version: ${version}` : undefined,
    stderr?.trim() ? `stderr:\n${stderr.trim()}` : undefined,
  ].filter(Boolean).join("\n"));
}

function commandCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
  if (command.includes("/") || command.includes("\\") || /\.(?:cmd|bat|exe|com)$/i.test(command)) return [command];
  const path = env.PATH;

  if (!path) return [command];

  const extensions = process.platform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];

  return path.split(delimiter)
    .filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => resolve(directory, `${command}${extension}`)));
}

function usesWindowsCommandShell(command: string): boolean {
  return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
}

function turnMatchesEvent(turn: CodexTurnAccumulator, event: CodexEvent): boolean {
  const params = asRecord(event.params);
  const eventThreadId = isJsonString(params?.threadId) ? params.threadId : undefined;

  const eventTurnId = isJsonString(params?.turnId)
    ? params.turnId
    : readString(asRecord(params?.turn), "id");

  if (eventThreadId && eventThreadId !== turn.threadId) return false;

  if (turn.turnId && eventTurnId && turn.turnId !== eventTurnId) return false;

  return eventThreadId === turn.threadId || Boolean(turn.turnId && eventTurnId === turn.turnId);
}

function asRecord(value: WireInput): JsonObject | undefined {
  return value !== null && isObjectValue(value) && !Array.isArray(value)
    // SAFETY: The surrounding checks or construction already match this type.
    ? unsafeNarrow<JsonObject>(value)
    : undefined;
}

function readString(value: WireInput, key: string): string | undefined {
  const result = asRecord(value)?.[key];

  return isJsonString(result) ? result : undefined;
}

function readArray(value: WireInput, key: string): WireInput[] | undefined {
  const result = asRecord(value)?.[key];

  return Array.isArray(result) ? result : undefined;
}

function readBoolean(value: WireInput, key: string): boolean | undefined {
  const result = asRecord(value)?.[key];

  return result === true || result === false ? result : undefined;
}

function directString(value: WireInput): string | undefined {
  return isJsonString(value) && value.trim() ? value.trim() : undefined;
}

function protocolErrorText(value: WireInput): string {
  const record = asRecord(value);

  if (!record) return String(value);
  const message = directString(record.message);
  const code = record.code;

  return message ? `codex app-server${code === undefined ? "" : ` ${String(code)}`}: ${message}` : String(value);
}

function errorMessage(error: WireInput): string {
  return error instanceof Error ? error.message : String(error);
}

function appendTail(value: string, chunk: string, maxBytes: number): string {
  const next = value + chunk;

  if (Buffer.byteLength(next, "utf8") <= maxBytes) return next;
  const bytes = Buffer.from(next, "utf8");

  return bytes.subarray(bytes.length - maxBytes).toString("utf8");
}

/** Maps `model/list` pages to selectable models, skipping ones hidden from Codex's own picker. */
export function codexModelsFromPages(pages: readonly WireInput[]): LocalAgentModel[] {
  return pages.flatMap((page) => readArray(page, "data") ?? []).flatMap((entry) => {
    const id = readString(entry, "model") ?? readString(entry, "id");

    if (!id || readBoolean(entry, "hidden") === true) return [];

    const efforts = (readArray(entry, "supportedReasoningEfforts") ?? [])
      .map((effort) => readString(effort, "reasoningEffort"))
      .filter((effort): effort is string => effort !== undefined);

    return [{
      id,
      ...optionalFields(readString(entry, "displayName") ? { name: readString(entry, "displayName")! } : undefined),
      ...optionalFields(efforts.length > 0 ? { efforts } : undefined),
      ...optionalFields(readBoolean(entry, "isDefault") === true ? { default: true } : undefined),
    }];
  });
}
