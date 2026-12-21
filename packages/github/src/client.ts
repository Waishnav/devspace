import {
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  GitHubApiError,
  MAX_CI_LOG_BYTES,
  MAX_HYDRATED_BLOB_BYTES,
  MAX_HYDRATED_FILES,
  MAX_HYDRATED_TOTAL_BYTES,
  MAX_VERIFY_DIRTY_FILES,
  MAX_VERIFY_WAIT_SECONDS,
  detectRepoSetupState,
  distillCiLog,
  parseRepoFullName,
  type GhRpcRequest,
  type GhRpcResult,
  type RepoSummary,
  type VerifyRunResult,
  type VerifyRunState,
} from "@devspace/core";
import { Effect } from "effect";
import { Octokit } from "octokit";
import { runGhRpcCommand } from "./gh-rpc.ts";
import type {
  GitHubGateway,
  HydratedRepoSnapshot,
  PushChangesInput,
  PushChangesResult,
  VerifyDispatchInput,
} from "./types.ts";

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".wasm",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp4",
  ".mov",
  ".mp3",
  ".sqlite",
  ".db",
  ".bin",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
]);

export function isSkippableVfsPath(filePath: string, sizeBytes?: number): boolean {
  if (sizeBytes !== undefined && sizeBytes > MAX_HYDRATED_BLOB_BYTES) {
    return true;
  }

  if (
    filePath.startsWith("node_modules/") ||
    filePath.includes("/node_modules/") ||
    filePath.startsWith(".git/") ||
    filePath.startsWith("dist/") ||
    filePath.includes("/dist/")
  ) {
    return true;
  }

  const dotIndex = filePath.lastIndexOf(".");

  if (dotIndex !== -1) {
    const ext = filePath.slice(dotIndex).toLowerCase();

    if (BINARY_EXTENSIONS.has(ext)) {
      return true;
    }
  }

  return false;
}

export function decodeBase64Utf8(base64Content: string): string {
  const cleaned = base64Content.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new TextDecoder("utf-8").decode(bytes);
}

function toGitHubError(operation: string, cause: Error | string): GitHubApiError {
  const message = cause instanceof Error ? cause.message : cause;

  return new GitHubApiError({ operation, message });
}

function mapConclusionToState(status: string | null, conclusion: string | null): VerifyRunState {
  if (status === "completed") {
    if (conclusion === "success") {
      return "passed";
    }

    if (conclusion === "cancelled") {
      return "cancelled";
    }

    return "failed";
  }

  if (status === "in_progress") {
    return "in_progress";
  }

  return "queued";
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * An Octokit client that is safe inside a Workers request. The throttling plugin queues every
 * request through module-level Bottleneck limiters shared across the isolate, so one request's
 * GitHub call could settle in another request's context and workerd cancels it as hung. Retry
 * also waits through Bottleneck. Both are off: a rate limit or 5xx surfaces at once as an error.
 */
export function createWorkerOctokit(token: string): Octokit {
  return new Octokit({ auth: token, throttle: { enabled: false }, retry: { enabled: false } });
}

export function createGitHubGateway(token: string): GitHubGateway {
  const octokit = createWorkerOctokit(token);

  // A GitHub App user token (ghu_) can read every public repo the user can, but can
  // only write where the app is installed. Installations are the source of truth
  // for which repos DevSpace can work in.
  const isAppUserToken = token.startsWith("ghu_");

  const listUserInstallations = async () =>
    (await octokit.rest.apps.listInstallationsForAuthenticatedUser({ per_page: 100 })).data.installations;

  const listRepos = (limit = 30): Effect.Effect<ReadonlyArray<RepoSummary>, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const perPage = Math.min(100, Math.max(1, limit));
        const items: RepoSummary[] = [];

        const pushRepo = (repo: {
          readonly full_name: string;
          readonly owner: { readonly login: string };
          readonly name: string;
          readonly default_branch?: string;
          readonly private: boolean;
          readonly description?: string | null;
          readonly pushed_at?: string | null;
          readonly updated_at?: string | null;
        }): void => {
          items.push({
            fullName: repo.full_name,
            owner: repo.owner.login,
            name: repo.name,
            defaultBranch: repo.default_branch ?? "main",
            private: repo.private,
            description: repo.description ?? "",
            hasDevspaceWorkflow: false,
            updatedAt: repo.pushed_at ?? repo.updated_at ?? new Date().toISOString(),
          });
        };

        // /user/repos would also list repos the app cannot write to.
        if (isAppUserToken) {
          for (const installation of await listUserInstallations()) {
            if (items.length >= perPage) {
              break;
            }

            const repos = await octokit.rest.apps.listInstallationReposForAuthenticatedUser({
              installation_id: installation.id,
              per_page: perPage - items.length,
            });

            for (const repo of repos.data.repositories) {
              pushRepo(repo);
            }
          }

          items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

          return items;
        }

        const response = await octokit.rest.repos.listForAuthenticatedUser({
          sort: "pushed",
          per_page: perPage,
        });

        for (const repo of response.data) {
          pushRepo(repo);
        }

        return items;
      },
      catch: (err) => toGitHubError("listRepos", err instanceof Error ? err : String(err)),
    });

  const isAppInstalledOn = (repoFullName: string): Effect.Effect<boolean, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        if (!isAppUserToken) {
          return true;
        }

        const target = repoFullName.toLowerCase();
        const owner = target.split("/")[0];

        for (const installation of await listUserInstallations()) {
          const account = installation.account;
          const login = account && "login" in account ? account.login.toLowerCase() : undefined;

          if (login !== owner) {
            continue;
          }

          if (installation.repository_selection === "all") {
            return true;
          }

          const pages = octokit.paginate.iterator(octokit.rest.apps.listInstallationReposForAuthenticatedUser, {
            installation_id: installation.id,
            per_page: 100,
          });

          for await (const page of pages) {
            if (page.data.some((repo) => repo.full_name.toLowerCase() === target)) {
              return true;
            }
          }
        }

        return false;
      },
      catch: (err) => toGitHubError("isAppInstalledOn", err instanceof Error ? err : String(err)),
    });

  const hydrateRepo = (
    repoFullName: string,
    ref?: string,
  ): Effect.Effect<HydratedRepoSnapshot, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(repoFullName);

        if (!parsed) {
          throw new Error(`Invalid repo identifier "${repoFullName}". Expected "owner/repo".`);
        }

        const repoResponse = await octokit.rest.repos.get({
          owner: parsed.owner,
          repo: parsed.name,
        });

        const defaultBranch = repoResponse.data.default_branch;
        const targetRef = ref && ref.trim().length > 0 ? ref.trim() : defaultBranch;

        const commitResponse = await octokit.rest.repos.getCommit({
          owner: parsed.owner,
          repo: parsed.name,
          ref: targetRef,
        });

        const baseSha = commitResponse.data.sha;
        const treeSha = commitResponse.data.commit.tree.sha;

        const treeResponse = await octokit.rest.git.getTree({
          owner: parsed.owner,
          repo: parsed.name,
          tree_sha: treeSha,
          recursive: "true",
        });

        const allPaths: string[] = [];
        const blobsToFetch: Array<{ readonly path: string; readonly sha: string; readonly size: number }> = [];
        let skippedFilesCount = 0;
        let plannedBytes = 0;

        for (const entry of treeResponse.data.tree) {
          if (entry.type !== "blob" || !entry.path || !entry.sha) {
            continue;
          }

          allPaths.push(entry.path);
          const entrySize = entry.size ?? 0;

          if (
            isSkippableVfsPath(entry.path, entry.size) ||
            blobsToFetch.length >= MAX_HYDRATED_FILES ||
            plannedBytes + entrySize > MAX_HYDRATED_TOTAL_BYTES
          ) {
            skippedFilesCount += 1;
            continue;
          }

          plannedBytes += entrySize;
          blobsToFetch.push({ path: entry.path, sha: entry.sha, size: entrySize });
        }

        const files = new Map<string, string>();
        let hydratedBytes = 0;
        const batchSize = 12;

        for (let offset = 0; offset < blobsToFetch.length; offset += batchSize) {
          const batch = blobsToFetch.slice(offset, offset + batchSize);

          const fetched = await Promise.all(
            batch.map(async (item) => {
              const blob = await octokit.rest.git.getBlob({
                owner: parsed.owner,
                repo: parsed.name,
                file_sha: item.sha,
              });

              const content =
                blob.data.encoding === "base64"
                  ? decodeBase64Utf8(blob.data.content)
                  : blob.data.content;

              return { path: item.path, content };
            }),
          );

          for (const item of fetched) {
            if (hydratedBytes + item.content.length > MAX_HYDRATED_TOTAL_BYTES) {
              skippedFilesCount += 1;
              continue;
            }

            hydratedBytes += item.content.length;
            files.set(item.path, item.content);
          }
        }

        const setupState = detectRepoSetupState(allPaths);

        return {
          repo: parsed.fullName,
          baseRef: targetRef,
          baseSha,
          defaultBranch,
          files,
          skippedFilesCount,
          setupState,
        };
      },
      catch: (err) => toGitHubError("hydrateRepo", err instanceof Error ? err : String(err)),
    });

  const pushChangesToRef = (input: PushChangesInput): Effect.Effect<PushChangesResult, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(input.repo);

        if (!parsed) {
          throw new Error(`Invalid repo identifier "${input.repo}"`);
        }

        if (input.changes.length > MAX_VERIFY_DIRTY_FILES) {
          throw new Error(
            `Refusing to push ${input.changes.length} changed files (limit: ${MAX_VERIFY_DIRTY_FILES}). Split into smaller changes or push via git.`,
          );
        }

        const baseCommit = await octokit.rest.git.getCommit({
          owner: parsed.owner,
          repo: parsed.name,
          commit_sha: input.baseSha,
        });

        const treeEntries: Array<{
          path: string;
          mode: "100644";
          type: "blob";
          sha: string | null;
        }> = [];

        for (const change of input.changes) {
          if (change.kind === "deleted") {
            treeEntries.push({
              path: change.path,
              mode: "100644",
              type: "blob",
              sha: null,
            });
            continue;
          }

          const content = input.currentFiles.get(change.path) ?? "";

          const blob = await octokit.rest.git.createBlob({
            owner: parsed.owner,
            repo: parsed.name,
            content,
            encoding: "utf-8",
          });

          treeEntries.push({
            path: change.path,
            mode: "100644",
            type: "blob",
            sha: blob.data.sha,
          });
        }

        const createdTree = await octokit.rest.git.createTree({
          owner: parsed.owner,
          repo: parsed.name,
          base_tree: baseCommit.data.tree.sha,
          tree: treeEntries,
        });

        const createdCommit = await octokit.rest.git.createCommit({
          owner: parsed.owner,
          repo: parsed.name,
          message: input.commitMessage,
          tree: createdTree.data.sha,
          parents: [input.baseSha],
        });

        const cleanBranch = input.targetRef.replace(/^refs\/heads\//, "");
        const fullRef = `refs/heads/${cleanBranch}`;

        try {
          await octokit.rest.git.updateRef({
            owner: parsed.owner,
            repo: parsed.name,
            ref: `heads/${cleanBranch}`,
            sha: createdCommit.data.sha,
            force: input.force ?? true,
          });
        } catch {
          await octokit.rest.git.createRef({
            owner: parsed.owner,
            repo: parsed.name,
            ref: fullRef,
            sha: createdCommit.data.sha,
          });
        }

        return {
          commitSha: createdCommit.data.sha,
          ref: cleanBranch,
        };
      },
      catch: (err) => toGitHubError("pushChangesToRef", err instanceof Error ? err : String(err)),
    });

  const fetchDistilledFailureLog = async (owner: string, repo: string, runId: number): Promise<string> => {
    const jobs = await octokit.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: runId });
    const chunks: string[] = [];

    for (const job of jobs.data.jobs) {
      if (job.conclusion !== "failure") {
        continue;
      }

      try {
        const logResp = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
          owner,
          repo,
          job_id: job.id,
        });

        const rawLog = String(logResp.data);
        const boundedLog = rawLog.length > MAX_CI_LOG_BYTES ? rawLog.slice(-MAX_CI_LOG_BYTES) : rawLog;
        chunks.push(`### ${job.name}\n${distillCiLog(boundedLog, { maxLines: 28 })}`);
      } catch {
        chunks.push(`### ${job.name}\n(failed job log unavailable)`);
      }

      if (chunks.length >= 2) {
        break;
      }
    }

    return chunks.length > 0 ? chunks.join("\n\n") : "(no failed job logs found)";
  };

  const pollVerifyRun = (
    repoFullName: string,
    runId: string,
    waitSeconds: number,
  ): Effect.Effect<VerifyRunResult, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(repoFullName);

        if (!parsed) {
          throw new Error(`Invalid repo "${repoFullName}"`);
        }

        const numericRunId = Number(runId);

        if (!Number.isInteger(numericRunId) || numericRunId <= 0) {
          throw new Error(`Invalid GitHub Actions run ID "${runId}"`);
        }

        const startedAt = Date.now();
        const deadline = startedAt + Math.max(0, Math.min(waitSeconds, MAX_VERIFY_WAIT_SECONDS)) * 1000;

        while (true) {
          const runResp = await octokit.rest.actions.getWorkflowRun({
            owner: parsed.owner,
            repo: parsed.name,
            run_id: numericRunId,
          });

          const run = runResp.data;
          const state = mapConclusionToState(run.status, run.conclusion);
          const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);

          if (state === "passed" || state === "failed" || state === "cancelled" || Date.now() >= deadline) {
            const distilledLog =
              state === "failed"
                ? await fetchDistilledFailureLog(parsed.owner, parsed.name, numericRunId)
                : undefined;

            return {
              runId: String(run.id),
              status: state,
              shadowRef: run.head_branch ?? "",
              commitSha: run.head_sha,
              workflowName: run.name ?? "GitHub Actions",
              target: "all",
              htmlUrl: run.html_url,
              summary:
                state === "passed"
                  ? `CI passed (${run.name ?? "workflow"}).`
                  : state === "failed"
                    ? `CI failed (${run.name ?? "workflow"}). See distilled errors below.`
                    : `CI is still ${state} after ${elapsedSeconds}s. Resume with: devspace verify --resume ${run.id}`,
              distilledLog,
              elapsedSeconds,
            };
          }

          await sleepMs(3000);
        }
      },
      catch: (err) => toGitHubError("pollVerifyRun", err instanceof Error ? err : String(err)),
    });

  const verifyShadowRef = (input: VerifyDispatchInput): Effect.Effect<VerifyRunResult, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(input.repo);

        if (!parsed) {
          throw new Error(`Invalid repo "${input.repo}"`);
        }

        const startedAt = Date.now();
        const workflowFile = DEVSPACE_VERIFY_WORKFLOW_PATH.split("/").pop() ?? "devspace-verify.yml";

        if (input.hasDevspaceWorkflow) {
          const repoMeta = await octokit.rest.repos.get({ owner: parsed.owner, repo: parsed.name });
          await octokit.rest.actions.createWorkflowDispatch({
            owner: parsed.owner,
            repo: parsed.name,
            workflow_id: workflowFile,
            ref: repoMeta.data.default_branch,
            inputs: {
              ref: input.shadowRef,
              target: input.target,
            },
          });
        }

        const deadline = startedAt + Math.max(3, Math.min(input.waitSeconds, MAX_VERIFY_WAIT_SECONDS)) * 1000;
        let matchedRunId: number | null = null;

        while (Date.now() <= deadline) {
          const runsResp = await octokit.rest.actions.listWorkflowRunsForRepo({
            owner: parsed.owner,
            repo: parsed.name,
            per_page: 10,
          });

          for (const run of runsResp.data.workflow_runs) {
            if (run.head_sha === input.commitSha || run.head_branch === input.shadowRef) {
              matchedRunId = run.id;
              break;
            }
          }

          if (matchedRunId !== null) {
            const remainingSeconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));

            return Effect.runPromise(pollVerifyRun(input.repo, String(matchedRunId), remainingSeconds));
          }

          await sleepMs(2500);
        }

        const fallbackStatus: VerifyRunState = input.hasDevspaceWorkflow ? "queued" : "no_ci";

        return {
          runId: "pending",
          status: fallbackStatus,
          shadowRef: input.shadowRef,
          commitSha: input.commitSha,
          workflowName: input.hasDevspaceWorkflow ? workflowFile : "none",
          target: input.target,
          summary: input.hasDevspaceWorkflow
            ? `Pushed ${input.shadowRef} (${input.commitSha.slice(0, 8)}) and dispatched ${workflowFile}; run is still queueing on GitHub Actions.`
            : `Pushed ${input.shadowRef} (${input.commitSha.slice(0, 8)}), but no CI workflow triggered. Run the devspace-setup skill to add .github/workflows/devspace-verify.yml.`,
          elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
        };
      },
      catch: (err) => toGitHubError("verifyShadowRef", err instanceof Error ? err : String(err)),
    });

  const executeGh = (request: GhRpcRequest): Effect.Effect<GhRpcResult, GitHubApiError> =>
    Effect.tryPromise({
      try: () => runGhRpcCommand(octokit, request),
      catch: (err) => toGitHubError("executeGh", err instanceof Error ? err : String(err)),
    });

  const gitLogRemote = (
    repoFullName: string,
    ref: string,
    limit: number,
  ): Effect.Effect<string, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(repoFullName);

        if (!parsed) {
          throw new Error(`Invalid repo "${repoFullName}"`);
        }

        const response = await octokit.rest.repos.listCommits({
          owner: parsed.owner,
          repo: parsed.name,
          sha: ref,
          per_page: Math.min(30, Math.max(1, limit)),
        });

        const lines: string[] = [];

        for (const commit of response.data) {
          const subject = (commit.commit.message.split("\n")[0] ?? "").trim();
          lines.push(`${commit.sha.slice(0, 8)} ${subject} (${commit.commit.author?.name ?? "unknown"})`);
        }

        return `${lines.join("\n")}\n`;
      },
      catch: (err) => toGitHubError("gitLogRemote", err instanceof Error ? err : String(err)),
    });

  const gitShowRemote = (repoFullName: string, spec: string): Effect.Effect<string, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const parsed = parseRepoFullName(repoFullName);

        if (!parsed) {
          throw new Error(`Invalid repo "${repoFullName}"`);
        }

        const colonIndex = spec.indexOf(":");

        if (colonIndex !== -1) {
          const ref = spec.slice(0, colonIndex);
          const filePath = spec.slice(colonIndex + 1);

          const response = await octokit.rest.repos.getContent({
            owner: parsed.owner,
            repo: parsed.name,
            path: filePath,
            ref,
          });

          if (!Array.isArray(response.data) && response.data.type === "file" && "content" in response.data) {
            return decodeBase64Utf8(response.data.content);
          }

          throw new Error(`"${spec}" is not a file.`);
        }

        const commit = await octokit.rest.repos.getCommit({
          owner: parsed.owner,
          repo: parsed.name,
          ref: spec,
        });

        const lines = [
          `commit ${commit.data.sha}`,
          `Author: ${commit.data.commit.author?.name ?? "unknown"}`,
          `Date:   ${commit.data.commit.author?.date ?? ""}`,
          "",
          commit.data.commit.message,
          "",
        ];

        for (const file of commit.data.files ?? []) {
          lines.push(`--- ${file.filename} (+${file.additions} -${file.deletions})`);

          if (file.patch) {
            lines.push(file.patch);
          }
        }

        return `${lines.join("\n")}\n`;
      },
      catch: (err) => toGitHubError("gitShowRemote", err instanceof Error ? err : String(err)),
    });

  return {
    listRepos,
    isAppInstalledOn,
    hydrateRepo,
    pushChangesToRef,
    verifyShadowRef,
    pollVerifyRun,
    executeGh,
    gitLogRemote,
    gitShowRemote,
  };
}
