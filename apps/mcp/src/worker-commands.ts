import {
  MAX_VERIFY_RUNS_PER_ORG_PER_DAY,
  verifyShadowRefFor,
  type AuthenticatedPrincipal,
  type BashExecutionOutput,
  type VerifyRunResult,
} from "@devspace/core";
import { createDb, verifyRun } from "@devspace/db";
import { createGitHubGateway, isPullRequestCreate, unsupportedGhForm } from "@devspace/github";
import { and, count, eq, gte } from "drizzle-orm";
import { Effect } from "effect";
import { CALL_WAIT_MS, resumeExec, syncBackToEdge } from "./codespace-routing.ts";
import type { WorkerEnv } from "./env.ts";
import { getRepoSettings } from "./repo-settings.ts";
import { VERIFY_USAGE, parseVerifyArgs, verifyCommandRefusal } from "./verify-args.ts";
import { logCostEvent, logRoutingEvent, toLabel, type CallSignal } from "./telemetry.ts";
import type { WorkspaceDO } from "./workspace-do.ts";

const SHELL_OPERATORS = new Set(["|", "&", ";", "<", ">", "\n"]);

/**
 * Tokenizes a simple standalone command (supporting single/double quotes and backslash escapes).
 * Returns null if the command uses shell pipelines, chaining, redirects, or substitutions: those
 * belong to the VFS shell. Operators inside quotes are literal text, as in a real shell, so
 * `devspace verify --cmd "npm ci && npm test"` stays standalone. Command substitution (`$(...)`,
 * backticks) still expands inside double quotes in a real shell, so it is refused there too.
 */
export function parseStandaloneCommand(command: string): ReadonlyArray<string> | null {
  const trimmed = command.trim();

  if (trimmed.length === 0) {
    return null;
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index] ?? "";

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (quote !== "'" && (ch === "`" || (ch === "$" && trimmed[index + 1] === "("))) {
      return null;
    }

    if (ch === "\\" && quote !== "'") {
      escaping = true;
      inToken = true;
      continue;
    }

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }

      continue;
    }

    if (SHELL_OPERATORS.has(ch)) {
      return null;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }

      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null || escaping) {
    return null;
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens.length > 0 ? tokens : null;
}

export function getVerifyDailyQuota(env: Pick<WorkerEnv, "MAX_VERIFY_RUNS_PER_ORG_PER_DAY">): number {
  const parsed = Number(env.MAX_VERIFY_RUNS_PER_ORG_PER_DAY ?? "");

  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }

  return MAX_VERIFY_RUNS_PER_ORG_PER_DAY;
}

async function checkVerifyDailyQuota(env: WorkerEnv, organizationId: string): Promise<string | null> {
  const limit = getVerifyDailyQuota(env);
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

  try {
    const db = createDb(env.DB);

    const rows = await db
      .select({ total: count() })
      .from(verifyRun)
      .where(and(eq(verifyRun.organizationId, organizationId), gte(verifyRun.createdAt, since)));

    const used = rows[0]?.total ?? 0;

    if (used >= limit) {
      return `Daily devspace verify quota reached (${used}/${limit} runs in the last 24h for this organization).`;
    }
  } catch (err) {
    logCostEvent({
      event: "verify.quota_check_skipped",
      organizationId,
      origin: "mcp",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return null;
}

interface WorkerCommandParams {
  readonly env: WorkerEnv;
  readonly principal: AuthenticatedPrincipal;
  readonly workspaceId: string;
  readonly stub: DurableObjectStub<WorkspaceDO>;
  readonly command: string;
  readonly operationId: string;
}

export interface WorkerCommandOutput extends BashExecutionOutput {
  /** What the command ran into, for the caller's routing telemetry. */
  readonly signals: ReadonlyArray<CallSignal>;
}

/**
 * Executes standalone `devspace ...` and `gh ...` commands inside the stateless Worker
 * so network waits and 25s GitHub Actions polling incur zero Durable Object wall-clock duration.
 */
export async function tryExecuteWorkerCommand(params: WorkerCommandParams): Promise<WorkerCommandOutput | null> {
  const signals: CallSignal[] = [];

  const output = await executeWorkerCommand(params, (signal) => {
    signals.push(signal);
  });

  return output === null ? null : { ...output, signals };
}

async function executeWorkerCommand(
  params: WorkerCommandParams,
  onSignal: (signal: CallSignal) => void,
): Promise<BashExecutionOutput | null> {
  const tokens = parseStandaloneCommand(params.command);

  if (!tokens) {
    return null;
  }

  const [program, ...args] = tokens;

  if (program !== "devspace" && program !== "gh") {
    return null;
  }

  if (program === "gh") {
    const metaRes = await params.stub.getMetadata(params.principal.organizationId);

    if (!metaRes.ok) {
      return { stdout: "", stderr: `${metaRes.error}\n`, exitCode: 1 };
    }

    const refusal = unsupportedGhForm(args, metaRes.metadata.repo);

    if (refusal) {
      onSignal({ kind: "unsupported", family: "gh", form: refusal.form });

      return { stdout: "", stderr: `${refusal.message}\n`, exitCode: 1 };
    }

    if (!params.principal.githubToken) {
      return {
        stdout: "",
        stderr: "gh requires an authenticated GitHub token on the DevSpace host.\n",
        exitCode: 1,
      };
    }

    const gateway = createGitHubGateway(params.principal.githubToken);

    const exit = await Effect.runPromiseExit(
      gateway.executeGh({
        args,
        repo: metaRes.metadata.repo,
        branch: metaRes.metadata.branchName,
        baseRef: metaRes.metadata.baseRef,
      }),
    );

    if (exit._tag === "Failure") {
      return { stdout: "", stderr: `gh failed: ${String(exit.cause)}\n`, exitCode: 1 };
    }

    if (exit.value.exitCode === 0 && isPullRequestCreate(args)) {
      onSignal({ kind: "pull_request" });
    }

    return exit.value;
  }

  const subcommand = args[0] ?? "status";

  if (subcommand === "exec") {
    const execId = args[1] === "--resume" ? args[2] : undefined;

    if (execId === undefined || args.length !== 3 || !/^ex_[0-9a-f]{32}$/.test(execId)) {
      return { stdout: "", stderr: `Usage: devspace exec --resume <exec_id>\n`, exitCode: 1 };
    }

    const metaRes = await params.stub.getMetadata(params.principal.organizationId);

    if (!metaRes.ok) {
      return { stdout: "", stderr: `${metaRes.error}\n`, exitCode: 1 };
    }

    const resumed = await resumeExec(params.env, params.principal, metaRes.metadata, execId);
    const output = resumed.content.map((part) => part.text).join("\n");

    return resumed.isError ? { stdout: "", stderr: `${output}\n`, exitCode: 1 } : { stdout: `${output}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "status") {
    const statusRes = await params.stub.getStatus(params.principal.organizationId);

    if (!statusRes.ok) {
      return { stdout: "", stderr: `${statusRes.error}\n`, exitCode: 1 };
    }

    const { metadata, diff } = statusRes;
    const routing = await params.stub.getRouting(params.principal.organizationId);
    const owner = routing.ok ? routing.ownership.owner : "edge";

    const lines = [
      `workspace: ${metadata.workspaceId}`,
      `repo: ${metadata.repo}`,
      `base: ${metadata.baseRef} (${metadata.baseSha.slice(0, 8)})`,
      `branch: ${metadata.branchName}`,
      `dirty_files: ${diff.files.length} (+${diff.totalAdditions} -${diff.totalDeletions})${owner === "edge" ? "" : " as of the last sync from the Codespace"}`,
      `files_held_by: ${owner === "edge" ? "edge" : owner === "codespace" ? "codespace (running)" : "codespace (stopped before syncing back; the next command wakes it)"}`,
      `ci_workflow: ${metadata.setupState.hasDevspaceWorkflow ? ".github/workflows/devspace-verify.yml (configured)" : "not configured (use devspace-setup skill)"}`,
    ];

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand !== "verify") {
    return { stdout: "", stderr: `${VERIFY_USAGE}\n`, exitCode: 1 };
  }

  onSignal({ kind: "verify" });

  if (params.env.DEVSPACE_KILL_SWITCH === "true" || params.env.DEVSPACE_VERIFY_ENABLED === "false") {
    return {
      stdout: "",
      stderr: "devspace verify is currently disabled by runtime circuit breaker.\n",
      exitCode: 1,
    };
  }

  const parsedArgs = parseVerifyArgs(args.slice(1));

  if (parsedArgs.kind === "invalid") {
    return { stdout: "", stderr: `${parsedArgs.message}\n`, exitCode: 1 };
  }

  if (!params.principal.githubToken) {
    return {
      stdout: "",
      stderr: "devspace verify requires an authenticated GitHub token on the DevSpace host.\n",
      exitCode: 1,
    };
  }

  const gateway = createGitHubGateway(params.principal.githubToken);

  if (parsedArgs.kind === "resume") {
    return resumeVerify(params, gateway, parsedArgs.runId, parsedArgs.waitSeconds);
  }

  return runVerify(params, gateway, parsedArgs);
}

type Gateway = ReturnType<typeof createGitHubGateway>;

function formatRun(run: VerifyRunResult, header: string, command?: string): BashExecutionOutput {
  const lines = [header, run.summary, run.htmlUrl ? `url: ${run.htmlUrl}` : ""];

  if (run.distilledLog) {
    lines.push(`\n${run.distilledLog}`);
  }

  if (run.commandOutput) {
    lines.push(`\n--- last lines of ${command === undefined ? "the command" : `\`${command}\``} ---\n${run.commandOutput}`);
  }

  return {
    stdout: `${lines.filter((line) => line.length > 0).join("\n")}\n`,
    stderr: "",
    exitCode: run.status === "failed" || run.status === "cancelled" ? 1 : 0,
  };
}

async function resumeVerify(
  params: WorkerCommandParams,
  gateway: Gateway,
  runId: string,
  waitSeconds: number,
): Promise<BashExecutionOutput> {
  const metaRes = await params.stub.getMetadata(params.principal.organizationId);

  if (!metaRes.ok) {
    return { stdout: "", stderr: `${metaRes.error}\n`, exitCode: 1 };
  }

  const startedAt = Date.now();
  const polled = await Effect.runPromiseExit(gateway.pollVerifyRun(metaRes.metadata.repo, runId, waitSeconds));

  const finished = (status: string) =>
    logRoutingEvent({
      event: "verify.finished",
      organizationId: params.principal.organizationId,
      workspaceId: params.workspaceId,
      status,
      resumed: true,
      elapsedMs: Date.now() - startedAt,
    });

  if (polled._tag === "Failure") {
    finished("resume_failed");

    return { stdout: "", stderr: `devspace verify --resume failed: ${String(polled.cause)}\n`, exitCode: 1 };
  }

  const run = polled.value;

  // A run id from another workspace or repository is GitHub-valid but not this workspace's result.
  if (run.shadowRef.length > 0 && run.shadowRef !== verifyShadowRefFor(metaRes.metadata.workspaceId)) {
    finished("resume_foreign_run");

    return {
      stdout: "",
      stderr: `Run ${runId} is not a devspace verify run of workspace ${metaRes.metadata.workspaceId}.\n`,
      exitCode: 1,
    };
  }

  finished(run.status);
  await updateVerifyRun(params, run);

  logCostEvent({
    event: "verify.resume.complete",
    operationId: params.operationId,
    organizationId: params.principal.organizationId,
    origin: "mcp",
    elapsedMs: Date.now() - startedAt,
    terminalReason: run.status,
  });

  return formatRun(run, `verify: ${run.status} (run ${run.runId}, ${run.elapsedSeconds}s)`);
}

async function updateVerifyRun(params: WorkerCommandParams, run: VerifyRunResult, id?: string): Promise<void> {
  try {
    const db = createDb(params.env.DB);

    const values = {
      status: run.status,
      githubRunId: run.runId === "pending" ? null : run.runId,
      htmlUrl: run.htmlUrl ?? null,
      summary: run.summary,
      distilledLog: run.distilledLog ?? null,
      updatedAt: new Date(),
    };

    await (id === undefined
      ? db
          .update(verifyRun)
          .set(values)
          .where(and(eq(verifyRun.githubRunId, run.runId), eq(verifyRun.organizationId, params.principal.organizationId)))
      : db.update(verifyRun).set(values).where(eq(verifyRun.id, id)));
  } catch (err) {
    logCostEvent({
      event: "verify.d1_update_failed",
      operationId: params.operationId,
      organizationId: params.principal.organizationId,
      origin: "mcp",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runVerify(
  params: WorkerCommandParams,
  gateway: Gateway,
  request: { readonly target: string; readonly command?: string; readonly waitSeconds: number },
): Promise<BashExecutionOutput> {
  const startedAt = Date.now();
  // The telemetry and history label; with --cmd the workflow's own target input stays "all".
  const label = request.command === undefined ? request.target : "--cmd";

  logRoutingEvent({
    event: "verify.started",
    organizationId: params.principal.organizationId,
    workspaceId: params.workspaceId,
    // A target name such as `typecheck`; anything else the model typed becomes a placeholder.
    target: toLabel(label),
  });

  const finished = (status: string) =>
    logRoutingEvent({
      event: "verify.finished",
      organizationId: params.principal.organizationId,
      workspaceId: params.workspaceId,
      status,
      resumed: false,
      elapsedMs: Date.now() - startedAt,
    });

  const refuse = (status: string, message: string): BashExecutionOutput => {
    finished(status);

    return { stdout: "", stderr: `${message}\n`, exitCode: 1 };
  };

  const quotaError = await checkVerifyDailyQuota(params.env, params.principal.organizationId);

  if (quotaError) {
    return refuse("quota_exceeded", quotaError);
  }

  // CI verifies the edge copy: while a Codespace holds newer files, bring them back first.
  const routing = await params.stub.getRouting(params.principal.organizationId);

  if (routing.ok && routing.ownership.owner !== "edge") {
    const notSynced = await syncBackToEdge({
      env: params.env,
      principal: params.principal,
      organizationId: params.principal.organizationId,
      workspaceId: params.workspaceId,
      metadata: routing.metadata,
      ownership: routing.ownership,
      deadline: Date.now() + CALL_WAIT_MS,
    });

    if (notSynced !== null) {
      return refuse("sync_back_failed", `devspace verify did not run: ${notSynced}`);
    }
  }

  const payloadRes = await params.stub.getVerifyPayload(params.principal.organizationId);

  if (!payloadRes.ok) {
    return refuse("payload_failed", payloadRes.error);
  }

  const { metadata, diff, dirtyFiles } = payloadRes;

  if (request.command !== undefined) {
    const settings = await getRepoSettings(createDb(params.env.DB), params.principal.organizationId, metadata.repo);
    const refusal = verifyCommandRefusal(metadata.setupState, settings.allowVerifyCommand, metadata.repo);

    if (refusal) {
      return refuse("command_refused", refusal);
    }
  }

  const shadowRef = verifyShadowRefFor(metadata.workspaceId);

  const pushResult = await Effect.runPromiseExit(
    gateway.pushChangesToRef({
      repo: metadata.repo,
      baseSha: metadata.baseSha,
      targetRef: shadowRef,
      changes: diff.files,
      currentFiles: new Map(dirtyFiles.map((file) => [file.path, file.content])),
      commitMessage: `devspace verify (${label})`,
      force: true,
    }),
  );

  if (pushResult._tag === "Failure") {
    return refuse("push_failed", `Failed to push shadow ref ${shadowRef}: ${String(pushResult.cause)}`);
  }

  // Recorded before dispatch, so the run counts toward the quota and shows in history even if the
  // dispatch then fails.
  const verifyRunId = `vr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const commitSha = pushResult.value.commitSha;

  try {
    const now = new Date();

    await createDb(params.env.DB).insert(verifyRun).values({
      id: verifyRunId,
      workspaceId: metadata.workspaceId,
      organizationId: params.principal.organizationId,
      repoFullName: metadata.repo,
      shadowRef,
      commitSha,
      target: label,
      githubRunId: null,
      status: "queued",
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    logCostEvent({
      event: "verify.d1_insert_failed",
      operationId: params.operationId,
      organizationId: params.principal.organizationId,
      origin: "mcp",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const verifyResult = await Effect.runPromiseExit(
    gateway.verifyShadowRef({
      repo: metadata.repo,
      shadowRef,
      commitSha,
      target: request.target,
      command: request.command,
      hasDevspaceWorkflow: metadata.setupState.hasDevspaceWorkflow,
      waitSeconds: request.waitSeconds,
    }),
  );

  if (verifyResult._tag === "Failure") {
    const message = `devspace verify dispatch failed: ${String(verifyResult.cause)}`;

    await updateVerifyRun(params, {
      runId: "pending",
      status: "failed",
      shadowRef,
      commitSha,
      workflowName: "none",
      target: label,
      summary: message.slice(0, 1000),
      elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
    }, verifyRunId);

    return refuse("dispatch_failed", message);
  }

  const run = verifyResult.value;
  finished(run.status);
  await updateVerifyRun(params, run, verifyRunId);

  logCostEvent({
    event: "verify.complete",
    operationId: params.operationId,
    organizationId: params.principal.organizationId,
    origin: "mcp",
    dirtyFiles: diff.files.length,
    elapsedMs: Date.now() - startedAt,
    terminalReason: run.status,
  });

  return formatRun(
    run,
    `verify: ${run.status} | ref=${shadowRef} | sha=${commitSha.slice(0, 8)} | run=${run.runId}`,
    request.command,
  );
}
