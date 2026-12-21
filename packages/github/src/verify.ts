import {
  DEVSPACE_COMMAND_STEP_NAME,
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  MAX_CI_LOG_BYTES,
  MAX_VERIFY_WAIT_SECONDS,
  distillCiLog,
  extractCommandOutputTail,
  parseRepoFullName,
  type RepoIdentifier,
  type VerifyRunResult,
  type VerifyRunState,
} from "@devspace/core";
import { RequestError, type Octokit } from "octokit";
import { z } from "zod";
import type { VerifyDispatchInput } from "./types.ts";

export type ShadowRefCleanup = "deleted" | "absent" | "kept";

/** Time as the verify loop sees it; tests substitute a virtual clock. */
export interface VerifyClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const realClock: VerifyClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const VERIFY_POLL_INTERVAL_MS = 3000;

const WORKFLOW_FILE = DEVSPACE_VERIFY_WORKFLOW_PATH.split("/").pop() ?? "devspace-verify.yml";

interface ActionsRun {
  readonly id: number;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly event?: string;
  readonly name?: string | null;
  readonly html_url: string;
}

function stateOf(run: Pick<ActionsRun, "status" | "conclusion">): VerifyRunState {
  if (run.status === "completed") {
    if (run.conclusion === "success") {
      return "passed";
    }

    return run.conclusion === "cancelled" ? "cancelled" : "failed";
  }

  return run.status === "in_progress" ? "in_progress" : "queued";
}

function isTerminal(state: VerifyRunState): boolean {
  return state === "passed" || state === "failed" || state === "cancelled";
}

/** A failed GitHub call, as the verify loop reasons about it. */
interface GitHubFailure {
  /** Absent for network failures, which never reached GitHub. */
  readonly status?: number;
  readonly message: string;
}

function toFailure(err: Error | string): GitHubFailure {
  if (err instanceof RequestError) {
    return { status: err.status, message: err.message };
  }

  return { message: err instanceof Error ? err.message : err };
}

/**
 * GitHub errors worth polling through: rate limits (403/429), server errors, and network failures
 * (no status). The Worker's Octokit has retry off, so the loop decides; a 401, 404 or 422 is final.
 */
function isTransient(failure: GitHubFailure): boolean {
  const { status } = failure;

  if (status === undefined || status === 429 || status >= 500) {
    return true;
  }

  return status === 403 && /rate limit/i.test(failure.message);
}

function describe(failure: GitHubFailure): string {
  return failure.status === undefined ? failure.message : `HTTP ${failure.status}: ${failure.message}`;
}

/** With `return_run_details`, GitHub answers a dispatch with the run it created. */
const DispatchRunDetails = z.object({ workflow_run_id: z.number().int().positive() });

function requireRepo(fullName: string): RepoIdentifier {
  const parsed = parseRepoFullName(fullName);

  if (!parsed) {
    throw new Error(`Invalid repo "${fullName}". Expected "owner/repo".`);
  }

  return parsed;
}

export interface PollOptions {
  /** `--cmd` was passed, so a passing run also returns the command's output. */
  readonly commandRequested?: boolean;
  readonly target?: string;
  /** The run id came from our own dispatch, so a 404 means GitHub has not caught up yet. */
  readonly justDispatched?: boolean;
}

/** GitHub Actions operations behind `devspace verify`, bounded so they fit in one Worker request. */
export function createVerifyOperations(octokit: Octokit, clock: VerifyClock = realClock) {
  const jobLog = async (repo: RepoIdentifier, jobId: number): Promise<string> => {
    const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
      owner: repo.owner,
      repo: repo.name,
      job_id: jobId,
    });

    const raw = String(response.data);

    return raw.length > MAX_CI_LOG_BYTES ? raw.slice(-MAX_CI_LOG_BYTES) : raw;
  };

  const failureLog = async (repo: RepoIdentifier, runId: number): Promise<string> => {
    const jobs = await octokit.rest.actions.listJobsForWorkflowRun({ owner: repo.owner, repo: repo.name, run_id: runId });
    const chunks: string[] = [];

    for (const job of jobs.data.jobs) {
      // A job that hit timeout-minutes concludes timed_out, not failure; its log matters as much.
      if (job.conclusion !== "failure" && job.conclusion !== "timed_out") {
        continue;
      }

      try {
        chunks.push(`### ${job.name}\n${distillCiLog(await jobLog(repo, job.id), { maxLines: 28 })}`);
      } catch {
        chunks.push(`### ${job.name}\n(failed job log unavailable)`);
      }

      if (chunks.length >= 2) {
        break;
      }
    }

    return chunks.length > 0 ? chunks.join("\n\n") : "(no failed job logs found)";
  };

  /** The tail of the `--cmd` step's output, when a job ran it. Detected by step name on resume. */
  const commandOutput = async (repo: RepoIdentifier, runId: number, requested: boolean): Promise<string | undefined> => {
    const jobs = await octokit.rest.actions.listJobsForWorkflowRun({ owner: repo.owner, repo: repo.name, run_id: runId });

    for (const job of jobs.data.jobs) {
      const ranCommandStep = (job.steps ?? []).some(
        (step) => step.name === DEVSPACE_COMMAND_STEP_NAME && step.conclusion === "success",
      );

      if (!ranCommandStep && !requested) {
        continue;
      }

      const tail = extractCommandOutputTail(await jobLog(repo, job.id));

      if (tail !== null) {
        return tail;
      }
    }

    return requested ? "(the command's output was not found in the job log)" : undefined;
  };

  /**
   * Polls one run until it completes or `deadline` passes. Transient GitHub errors are polled
   * through; when time runs out the result carries the run id to resume with.
   */
  const pollRun = async (
    repo: RepoIdentifier,
    runId: number,
    startedAt: number,
    deadline: number,
    options: PollOptions,
  ): Promise<VerifyRunResult> => {
    let last: ActionsRun | null = null;
    let lastError: GitHubFailure | null = null;

    while (true) {
      try {
        const response = await octokit.rest.actions.getWorkflowRun({ owner: repo.owner, repo: repo.name, run_id: runId });
        last = response.data;
        lastError = null;
      } catch (err) {
        const failure = toFailure(err instanceof Error ? err : String(err));

        // GitHub can 404 a run it just reported creating; until the run is seen once, that is lag.
        const notVisibleYet = options.justDispatched === true && last === null && failure.status === 404;

        if (!isTransient(failure) && !notVisibleYet) {
          throw new Error(`Could not read GitHub Actions run ${runId}: ${describe(failure)}`);
        }

        lastError = failure;
      }

      const state = last ? stateOf(last) : "queued";

      if (last && isTerminal(state)) {
        return finish(repo, last, state, startedAt, options);
      }

      if (clock.now() + VERIFY_POLL_INTERVAL_MS > deadline) {
        const elapsedSeconds = Math.round((clock.now() - startedAt) / 1000);
        const note = lastError ? ` GitHub returned an error on the last check (${describe(lastError)}).` : "";

        return {
          runId: String(runId),
          status: state,
          shadowRef: last?.head_branch ?? "",
          commitSha: last?.head_sha ?? "",
          workflowName: last?.name ?? WORKFLOW_FILE,
          target: options.target ?? "all",
          htmlUrl: last?.html_url,
          summary: `CI is still ${state} after ${elapsedSeconds}s.${note} Resume with: devspace verify --resume ${runId}`,
          elapsedSeconds,
        };
      }

      await clock.sleep(VERIFY_POLL_INTERVAL_MS);
    }
  };

  const finish = async (
    repo: RepoIdentifier,
    run: ActionsRun,
    state: VerifyRunState,
    startedAt: number,
    options: PollOptions,
  ): Promise<VerifyRunResult> => {
    const name = run.name ?? "workflow";
    let distilledLog: string | undefined;
    let output: string | undefined;

    // Log downloads are best-effort: the run's outcome is already known.
    try {
      if (state === "failed") {
        distilledLog = await failureLog(repo, run.id);
      } else if (state === "passed") {
        output = await commandOutput(repo, run.id, options.commandRequested === true);
      }
    } catch (err) {
      distilledLog = `(job logs unavailable: ${describe(toFailure(err instanceof Error ? err : String(err)))})`;
    }

    return {
      runId: String(run.id),
      status: state,
      shadowRef: run.head_branch ?? "",
      commitSha: run.head_sha,
      workflowName: name,
      target: options.target ?? "all",
      htmlUrl: run.html_url,
      summary:
        state === "passed"
          ? `CI passed (${name}).`
          : state === "failed"
            ? `CI failed (${name}). See distilled errors below.`
            : `CI run was cancelled (${name}); a newer devspace verify of this workspace supersedes it, or it was cancelled on GitHub.`,
      distilledLog,
      commandOutput: output,
      elapsedSeconds: Math.round((clock.now() - startedAt) / 1000),
    };
  };

  const deadlineFrom = (startedAt: number, waitSeconds: number) =>
    startedAt + Math.max(0, Math.min(waitSeconds, MAX_VERIFY_WAIT_SECONDS)) * 1000;

  const pollVerifyRun = async (
    repoFullName: string,
    runId: string,
    waitSeconds: number,
    options: PollOptions = {},
  ): Promise<VerifyRunResult> => {
    const repo = requireRepo(repoFullName);
    const numericRunId = Number(runId);

    if (!Number.isInteger(numericRunId) || numericRunId <= 0) {
      throw new Error(`Invalid GitHub Actions run ID "${runId}"`);
    }

    const startedAt = clock.now();

    return pollRun(repo, numericRunId, startedAt, deadlineFrom(startedAt, waitSeconds), options);
  };

  /**
   * Dispatches the verify workflow on the shadow ref and asks GitHub for the run it created, so the
   * run is known exactly. Returns null when GitHub answers without run details.
   */
  const dispatch = async (repo: RepoIdentifier, input: VerifyDispatchInput): Promise<number | null> => {
    const inputs = input.command === undefined ? { target: input.target } : { target: input.target, command: input.command };

    try {
      const response = await octokit.request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
        owner: repo.owner,
        repo: repo.name,
        workflow_id: WORKFLOW_FILE,
        ref: input.shadowRef,
        inputs,
        return_run_details: true,
      });

      const details = DispatchRunDetails.safeParse(response.data);

      return details.success ? details.data.workflow_run_id : null;
    } catch (err) {
      throw new Error(
        `GitHub refused to dispatch ${WORKFLOW_FILE} on ${input.shadowRef}: ${describe(toFailure(err instanceof Error ? err : String(err)))}. The workflow must be on the default branch with a workflow_dispatch trigger.`,
      );
    }
  };

  /**
   * Finds a run for this exact commit: a dispatch of the verify workflow on the shadow ref, or,
   * without the workflow, a push-triggered run. Polls through transient errors until `deadline`.
   */
  const findRun = async (repo: RepoIdentifier, input: VerifyDispatchInput, deadline: number): Promise<number | null> => {
    while (true) {
      try {
        const response = input.hasDevspaceWorkflow
          ? await octokit.rest.actions.listWorkflowRuns({
              owner: repo.owner,
              repo: repo.name,
              workflow_id: WORKFLOW_FILE,
              branch: input.shadowRef,
              event: "workflow_dispatch",
              head_sha: input.commitSha,
              per_page: 10,
            })
          : await octokit.rest.actions.listWorkflowRunsForRepo({
              owner: repo.owner,
              repo: repo.name,
              event: "push",
              head_sha: input.commitSha,
              per_page: 10,
            });

        const match = response.data.workflow_runs.find(
          (run) => run.head_sha === input.commitSha && run.head_branch === input.shadowRef,
        );

        if (match) {
          return match.id;
        }
      } catch (err) {
        const failure = toFailure(err instanceof Error ? err : String(err));

        if (!isTransient(failure)) {
          throw new Error(`Could not list GitHub Actions runs: ${describe(failure)}`);
        }
      }

      if (clock.now() + VERIFY_POLL_INTERVAL_MS > deadline) {
        return null;
      }

      await clock.sleep(VERIFY_POLL_INTERVAL_MS);
    }
  };

  const verifyShadowRef = async (input: VerifyDispatchInput): Promise<VerifyRunResult> => {
    const repo = requireRepo(input.repo);
    const startedAt = clock.now();
    const deadline = deadlineFrom(startedAt, input.waitSeconds);
    const options: PollOptions = { commandRequested: input.command !== undefined, target: input.target };

    const dispatchedRunId = input.hasDevspaceWorkflow ? await dispatch(repo, input) : null;

    if (dispatchedRunId !== null) {
      return pollRun(repo, dispatchedRunId, startedAt, deadline, { ...options, justDispatched: true });
    }

    const foundRunId = await findRun(repo, input, deadline);

    if (foundRunId !== null) {
      return pollRun(repo, foundRunId, startedAt, deadline, options);
    }

    const elapsedSeconds = Math.round((clock.now() - startedAt) / 1000);

    return {
      runId: "pending",
      status: input.hasDevspaceWorkflow ? "queued" : "no_ci",
      shadowRef: input.shadowRef,
      commitSha: input.commitSha,
      workflowName: input.hasDevspaceWorkflow ? WORKFLOW_FILE : "none",
      target: input.target,
      summary: input.hasDevspaceWorkflow
        ? `Dispatched ${WORKFLOW_FILE} on ${input.shadowRef} (${input.commitSha.slice(0, 8)}), but GitHub has not listed the run yet. Run devspace verify again in a moment.`
        : `Pushed ${input.shadowRef} (${input.commitSha.slice(0, 8)}), but no CI workflow ran for it. Read the devspace-setup skill to add ${DEVSPACE_VERIFY_WORKFLOW_PATH}.`,
      elapsedSeconds,
    };
  };

  /**
   * Deletes a workspace's shadow branch, but only while its head is a commit `devspace verify`
   * pushed (`verifyCommits`): the same name is the workspace's default working branch, so a branch
   * someone pushed real work to is kept.
   */
  const deleteShadowRef = async (
    repoFullName: string,
    shadowRef: string,
    verifyCommits: ReadonlySet<string>,
  ): Promise<ShadowRefCleanup> => {
    const repo = requireRepo(repoFullName);
    const branch = shadowRef.replace(/^refs\/heads\//, "");

    if (!branch.startsWith("devspace/")) {
      throw new Error(`Refusing to delete ${branch}: only devspace/* shadow branches are deleted.`);
    }

    let head: string;

    try {
      head = (await octokit.rest.git.getRef({ owner: repo.owner, repo: repo.name, ref: `heads/${branch}` })).data.object.sha;
    } catch (err) {
      if (toFailure(err instanceof Error ? err : String(err)).status === 404) {
        return "absent";
      }

      throw err;
    }

    if (!verifyCommits.has(head)) {
      return "kept";
    }

    try {
      await octokit.rest.git.deleteRef({ owner: repo.owner, repo: repo.name, ref: `heads/${branch}` });
    } catch (err) {
      const { status } = toFailure(err instanceof Error ? err : String(err));

      // 422 "Reference does not exist": deleted in between.
      if (status === 422 || status === 404) {
        return "absent";
      }

      throw err;
    }

    return "deleted";
  };

  return { verifyShadowRef, pollVerifyRun, deleteShadowRef };
}
