import {
  MAX_VERIFY_RUNS_PER_ORG_PER_DAY,
  MAX_VERIFY_WAIT_SECONDS,
  type AuthenticatedPrincipal,
  type BashExecutionOutput,
} from "@devspace/core";
import { createDb, verifyRun } from "@devspace/db";
import { createGitHubGateway, isPullRequestCreate, unsupportedGhForm } from "@devspace/github";
import { and, count, eq, gte } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkerEnv } from "./env.ts";
import { logCostEvent, logRoutingEvent, toLabel, type CallSignal } from "./telemetry.ts";
import type { WorkspaceDO } from "./workspace-do.ts";

const SHELL_OPERATOR_PATTERN = /[|&;<>`\n]|\$\(/;

/**
 * Tokenizes a simple standalone command (supporting single/double quotes and backslash escapes).
 * Returns null if the command uses shell pipelines, chaining, redirects, or subshells.
 */
export function parseStandaloneCommand(command: string): ReadonlyArray<string> | null {
  const trimmed = command.trim();

  if (trimmed.length === 0 || SHELL_OPERATOR_PATTERN.test(trimmed)) {
    return null;
  }

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index] ?? "";

    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (ch === "\\" && quote !== "'") {
      escaping = true;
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

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }

      continue;
    }

    current += ch;
  }

  if (quote !== null || escaping) {
    return null;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens.length > 0 ? tokens : null;
}

function getVerifyDailyQuota(env: WorkerEnv): number {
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

  if (subcommand === "status") {
    const statusRes = await params.stub.getStatus(params.principal.organizationId);

    if (!statusRes.ok) {
      return { stdout: "", stderr: `${statusRes.error}\n`, exitCode: 1 };
    }

    const { metadata, diff } = statusRes;

    const lines = [
      `workspace: ${metadata.workspaceId}`,
      `repo: ${metadata.repo}`,
      `base: ${metadata.baseRef} (${metadata.baseSha.slice(0, 8)})`,
      `branch: ${metadata.branchName}`,
      `dirty_files: ${diff.files.length} (+${diff.totalAdditions} -${diff.totalDeletions})`,
      `ci_workflow: ${metadata.setupState.hasDevspaceWorkflow ? ".github/workflows/devspace-verify.yml (configured)" : "not configured (use devspace-setup skill)"}`,
    ];

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand !== "verify") {
    return {
      stdout: "",
      stderr: "Usage: devspace status | devspace verify [target] [--wait 20] | devspace verify --resume <run_id>\n",
      exitCode: 1,
    };
  }

  onSignal({ kind: "verify" });

  if (params.env.DEVSPACE_KILL_SWITCH === "true" || params.env.DEVSPACE_VERIFY_ENABLED === "false") {
    return {
      stdout: "",
      stderr: "devspace verify is currently disabled by runtime circuit breaker.\n",
      exitCode: 1,
    };
  }

  if (!params.principal.githubToken) {
    return {
      stdout: "",
      stderr: "devspace verify requires an authenticated GitHub token on the DevSpace host.\n",
      exitCode: 1,
    };
  }

  const gateway = createGitHubGateway(params.principal.githubToken);
  const resumeIdx = args.indexOf("--resume");
  const waitIdx = args.indexOf("--wait");
  const waitSeconds = waitIdx !== -1 ? Number(args[waitIdx + 1] ?? "20") : 20;
  const boundedWait = Number.isFinite(waitSeconds) ? Math.max(0, Math.min(MAX_VERIFY_WAIT_SECONDS, waitSeconds)) : 20;

  if (resumeIdx !== -1) {
    const runId = args[resumeIdx + 1] ?? "";

    if (runId.length === 0) {
      return { stdout: "", stderr: "Usage: devspace verify --resume <run_id>\n", exitCode: 1 };
    }

    const metaRes = await params.stub.getMetadata(params.principal.organizationId);

    if (!metaRes.ok) {
      return { stdout: "", stderr: `${metaRes.error}\n`, exitCode: 1 };
    }

    const startedAt = Date.now();
    const polled = await Effect.runPromiseExit(gateway.pollVerifyRun(metaRes.metadata.repo, runId, boundedWait));

    if (polled._tag === "Failure") {
      return { stdout: "", stderr: `devspace verify --resume failed: ${String(polled.cause)}\n`, exitCode: 1 };
    }

    const run = polled.value;

    logRoutingEvent({
      event: "verify.finished",
      organizationId: params.principal.organizationId,
      workspaceId: params.workspaceId,
      status: run.status,
      resumed: true,
      elapsedMs: Date.now() - startedAt,
    });

    try {
      const db = createDb(params.env.DB);

      await db
        .update(verifyRun)
        .set({
          status: run.status,
          htmlUrl: run.htmlUrl ?? null,
          summary: run.summary,
          distilledLog: run.distilledLog ?? null,
          updatedAt: new Date(),
        })
        .where(eq(verifyRun.githubRunId, run.runId));
    } catch (err) {
      logCostEvent({
        event: "verify.resume.d1_update_failed",
        operationId: params.operationId,
        organizationId: params.principal.organizationId,
        origin: "mcp",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    logCostEvent({
      event: "verify.resume.complete",
      operationId: params.operationId,
      organizationId: params.principal.organizationId,
      origin: "mcp",
      elapsedMs: Date.now() - startedAt,
      terminalReason: run.status,
    });

    const lines = [
      `verify: ${run.status} (run ${run.runId}, ${run.elapsedSeconds}s)`,
      run.summary,
      run.htmlUrl ? `url: ${run.htmlUrl}` : "",
      run.distilledLog ? `\n${run.distilledLog}` : "",
    ].filter((line) => line.length > 0);

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: run.status === "failed" ? 1 : 0 };
  }

  const quotaError = await checkVerifyDailyQuota(params.env, params.principal.organizationId);

  if (quotaError) {
    return { stdout: "", stderr: `${quotaError}\n`, exitCode: 1 };
  }

  const payloadRes = await params.stub.getVerifyPayload(params.principal.organizationId);

  if (!payloadRes.ok) {
    return { stdout: "", stderr: `${payloadRes.error}\n`, exitCode: 1 };
  }

  const startedAt = Date.now();
  const { metadata, diff, dirtyFiles } = payloadRes;
  const targetArg = args[1] && !args[1].startsWith("-") ? args[1] : "all";
  const shadowRef = `devspace/${metadata.workspaceId}`;

  const finished = (status: string) =>
    logRoutingEvent({
      event: "verify.finished",
      organizationId: params.principal.organizationId,
      workspaceId: params.workspaceId,
      status,
      resumed: false,
      elapsedMs: Date.now() - startedAt,
    });

  logRoutingEvent({
    event: "verify.started",
    organizationId: params.principal.organizationId,
    workspaceId: params.workspaceId,
    // A target name such as `typecheck`; anything else the model typed becomes a placeholder.
    target: toLabel(targetArg),
  });
  const currentFilesMap = new Map<string, string>();

  for (const file of dirtyFiles) {
    currentFilesMap.set(file.path, file.content);
  }

  const pushResult = await Effect.runPromiseExit(
    gateway.pushChangesToRef({
      repo: metadata.repo,
      baseSha: metadata.baseSha,
      targetRef: shadowRef,
      changes: diff.files,
      currentFiles: currentFilesMap,
      commitMessage: `devspace verify (${targetArg})`,
      force: true,
    }),
  );

  if (pushResult._tag === "Failure") {
    finished("push_failed");

    return {
      stdout: "",
      stderr: `Failed to push shadow ref ${shadowRef}: ${String(pushResult.cause)}\n`,
      exitCode: 1,
    };
  }

  const verifyResult = await Effect.runPromiseExit(
    gateway.verifyShadowRef({
      repo: metadata.repo,
      shadowRef,
      commitSha: pushResult.value.commitSha,
      target: targetArg,
      hasDevspaceWorkflow: metadata.setupState.hasDevspaceWorkflow,
      waitSeconds: boundedWait,
    }),
  );

  if (verifyResult._tag === "Failure") {
    finished("dispatch_failed");

    return {
      stdout: "",
      stderr: `devspace verify dispatch failed: ${String(verifyResult.cause)}\n`,
      exitCode: 1,
    };
  }

  const run = verifyResult.value;
  const now = new Date();
  finished(run.status);

  try {
    const db = createDb(params.env.DB);

    await db.insert(verifyRun).values({
      id: `vr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      workspaceId: metadata.workspaceId,
      organizationId: params.principal.organizationId,
      repoFullName: metadata.repo,
      shadowRef: run.shadowRef,
      commitSha: run.commitSha,
      target: run.target,
      githubRunId: run.runId === "pending" ? null : run.runId,
      status: run.status,
      htmlUrl: run.htmlUrl ?? null,
      summary: run.summary,
      distilledLog: run.distilledLog ?? null,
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

  logCostEvent({
    event: "verify.complete",
    operationId: params.operationId,
    organizationId: params.principal.organizationId,
    origin: "mcp",
    dirtyFiles: diff.files.length,
    elapsedMs: Date.now() - startedAt,
    terminalReason: run.status,
  });

  const lines = [
    `verify: ${run.status} | ref=${run.shadowRef} | sha=${run.commitSha.slice(0, 8)} | run=${run.runId}`,
    run.summary,
    run.htmlUrl ? `url: ${run.htmlUrl}` : "",
    run.distilledLog ? `\n${run.distilledLog}` : "",
  ].filter((line) => line.length > 0);

  return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: run.status === "failed" ? 1 : 0 };
}
