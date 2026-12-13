import {
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  GitHubApiError,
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

const MAX_BLOB_BYTES = 256 * 1024;
const MAX_HYDRATED_FILES = 1200;

export function isSkippableVfsPath(filePath: string, sizeBytes?: number): boolean {
  if (sizeBytes !== undefined && sizeBytes > MAX_BLOB_BYTES) {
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

export function createGitHubGateway(token: string): GitHubGateway {
  const octokit = new Octokit({ auth: token });

  const listRepos = (limit = 30): Effect.Effect<ReadonlyArray<RepoSummary>, GitHubApiError> =>
    Effect.tryPromise({
      try: async () => {
        const response = await octokit.rest.repos.listForAuthenticatedUser({
          sort: "pushed",
          per_page: Math.min(100, Math.max(1, limit)),
        });

        const items: RepoSummary[] = [];

        for (const repo of response.data) {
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
        }

        return items;
      },
      catch: (err) => toGitHubError("listRepos", err instanceof Error ? err : String(err)),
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
        const blobsToFetch: Array<{ readonly path: string; readonly sha: string }> = [];
        let skippedFilesCount = 0;

        for (const entry of treeResponse.data.tree) {
          if (entry.type !== "blob" || !entry.path || !entry.sha) {
            continue;
          }

          allPaths.push(entry.path);

          if (isSkippableVfsPath(entry.path, entry.size) || blobsToFetch.length >= MAX_HYDRATED_FILES) {
            skippedFilesCount += 1;
            continue;
          }

          blobsToFetch.push({ path: entry.path, sha: entry.sha });
        }

        const files = new Map<string, string>();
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

        chunks.push(`### ${job.name}\n${distillCiLog(String(logResp.data), { maxLines: 28 })}`);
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
        const deadline = startedAt + Math.max(0, Math.min(waitSeconds, 25)) * 1000;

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

        const deadline = startedAt + Math.max(3, Math.min(input.waitSeconds, 25)) * 1000;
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
    hydrateRepo,
    pushChangesToRef,
    verifyShadowRef,
    pollVerifyRun,
    executeGh,
    gitLogRemote,
    gitShowRemote,
  };
}
