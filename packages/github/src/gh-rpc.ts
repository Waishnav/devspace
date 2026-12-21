import { MAX_CI_LOG_BYTES, distillCiLog, parseRepoFullName, type GhRpcRequest, type GhRpcResult } from "@devspace/core";
import type { Octokit } from "octokit";

export interface ParsedFlags {
  readonly positionals: ReadonlyArray<string>;
  readonly flags: ReadonlyMap<string, string>;
  readonly boolFlags: ReadonlySet<string>;
}

const VALUE_FLAGS = new Set([
  "-t",
  "--title",
  "-b",
  "--body",
  "-B",
  "--base",
  "-H",
  "--head",
  "-L",
  "--limit",
  "-R",
  "--repo",
  "-r",
  "--ref",
  "-f",
  "--field",
  "-X",
  "--method",
  "--state",
]);

export function parseGhArgs(args: ReadonlyArray<string>): ParsedFlags {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const boolFlags = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";

    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }

    const eqIndex = token.indexOf("=");

    if (eqIndex !== -1) {
      flags.set(token.slice(0, eqIndex), token.slice(eqIndex + 1));
      continue;
    }

    if (VALUE_FLAGS.has(token) && index + 1 < args.length) {
      const nextValue = args[index + 1] ?? "";
      flags.set(token, nextValue);
      index += 1;
      continue;
    }

    boolFlags.add(token);
  }

  return { positionals, flags, boolFlags };
}

function getFlag(parsed: ParsedFlags, longName: string, shortName?: string): string | undefined {
  return parsed.flags.get(longName) ?? (shortName ? parsed.flags.get(shortName) : undefined);
}

function hasFlag(parsed: ParsedFlags, longName: string, shortName?: string): boolean {
  return parsed.boolFlags.has(longName) || (shortName ? parsed.boolFlags.has(shortName) : false);
}

function getGhHelpText(): string {
  return [
    "DevSpace Edge VFS gh CLI (host-RPC over GitHub API):",
    "  gh pr list | view [num] | create --title ... --body ... | checks [num] | comment <num> --body ... | diff [num] | edit <num> | merge <num>",
    "  gh run list [--limit N] | view <id> [--log-failed]",
    "  gh workflow run <workflow> [--ref <branch>]",
    "  gh issue list | view <num> | create --title ... --body ... | comment <num> --body ...",
    "  gh repo view",
    "  gh search code <query>",
    "  gh api <endpoint> (read-only GET)",
  ].join("\n");
}

function findFlag(parsed: ParsedFlags, names: ReadonlyArray<string>): string | undefined {
  return names.find((name) => parsed.flags.has(name) || parsed.boolFlags.has(name));
}

/**
 * A refused gh form: `form` is a short label for telemetry (the flag, never its
 * value or the command line), `message` is the line the model reads.
 */
export interface GhRefusal {
  readonly form: string;
  readonly message: string;
}

/**
 * gh forms the host-RPC shim cannot serve. Without this check an unknown flag is
 * parsed as a no-op and the command answers in a different shape than asked
 * (`--json` prints the text view), so refuse and name what works instead.
 */
export function unsupportedGhForm(args: ReadonlyArray<string>, repo: string): GhRefusal | undefined {
  const parsed = parseGhArgs(args);

  if (parsed.positionals[0] === "api") {
    const jq = findFlag(parsed, ["--jq", "-q", "--template", "-t"]);

    if (jq) {
      return { form: `gh api ${jq}`, message: "gh api --jq/--template is not supported; pipe instead: gh api <endpoint> | jq '<filter>'" };
    }

    const field = findFlag(parsed, ["-f", "-F", "--field", "--raw-field", "--input"]);

    if (field) {
      return {
        form: `gh api ${field}`,
        message: `gh api is read-only (GET) here and ignores fields; put query parameters in the endpoint, e.g. gh api 'repos/${repo}/pulls?state=closed&per_page=50'`,
      };
    }

    const paginate = findFlag(parsed, ["--paginate", "--slurp"]);

    if (paginate) {
      return { form: `gh api ${paginate}`, message: "gh api --paginate is not supported; request pages explicitly with ?per_page=100&page=<n>" };
    }

    const header = findFlag(parsed, ["-H", "--header", "-i", "--include"]);

    if (header) {
      return {
        form: `gh api ${header}`,
        message: "gh api custom headers are not supported; responses are always the JSON body. For raw file content: gh api <contents endpoint> | jq -r .content | base64 -d",
      };
    }

    return undefined;
  }

  const json = findFlag(parsed, ["--json", "--jq", "-q", "--template"]);

  if (json) {
    return {
      form: `gh ${json}`,
      message: `gh --json/--jq is not supported; these commands print fixed text. For structured data use gh api with jq, e.g. gh api repos/${repo}/pulls/<number> | jq '.title'`,
    };
  }

  const web = findFlag(parsed, ["--web", "-w"]);

  if (web) {
    return { form: `gh ${web}`, message: "gh --web cannot open a browser here; drop --web for the text view." };
  }

  return undefined;
}

/** `gh pr create`: the call that ends a workspace in a pull request when it succeeds. */
export function isPullRequestCreate(args: ReadonlyArray<string>): boolean {
  const [group, subcommand] = parseGhArgs(args).positionals;

  return group === "pr" && subcommand === "create";
}

export async function runGhRpcCommand(
  octokit: Octokit,
  request: GhRpcRequest,
): Promise<GhRpcResult> {
  if (request.args.length === 0 || request.args[0] === "--help" || request.args[0] === "-h") {
    return { stdout: `${getGhHelpText()}\n`, stderr: "", exitCode: 0 };
  }

  const parsed = parseGhArgs(request.args);
  const repoOverride = getFlag(parsed, "--repo", "-R") ?? request.repo;
  const repoId = parseRepoFullName(repoOverride);

  if (!repoId) {
    return { stdout: "", stderr: `Invalid repository "${repoOverride}"\n`, exitCode: 1 };
  }

  const unsupported = unsupportedGhForm(request.args, repoId.fullName);

  if (unsupported) {
    return { stdout: "", stderr: `${unsupported.message}\n`, exitCode: 1 };
  }

  const [group, subcommand, ...rest] = parsed.positionals;

  if (group === "pr") {
    return handlePrCommands(octokit, repoId.owner, repoId.name, subcommand, rest, parsed, request);
  }

  if (group === "run") {
    return handleRunCommands(octokit, repoId.owner, repoId.name, subcommand, rest, parsed);
  }

  if (group === "workflow") {
    return handleWorkflowCommands(octokit, repoId.owner, repoId.name, subcommand, rest, parsed, request);
  }

  if (group === "issue") {
    return handleIssueCommands(octokit, repoId.owner, repoId.name, subcommand, rest, parsed);
  }

  if (group === "repo" && subcommand === "view") {
    const response = await octokit.rest.repos.get({ owner: repoId.owner, repo: repoId.name });
    const data = response.data;

    const lines = [
      `name: ${data.full_name}`,
      `default_branch: ${data.default_branch}`,
      `private: ${String(data.private)}`,
      `description: ${data.description ?? ""}`,
      `url: ${data.html_url}`,
    ];

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (group === "search" && subcommand === "code") {
    const queryTerms = rest.join(" ").trim();

    if (queryTerms.length === 0) {
      return { stdout: "", stderr: "Usage: gh search code <query>\n", exitCode: 1 };
    }

    const response = await octokit.rest.search.code({
      q: `${queryTerms} repo:${repoId.fullName}`,
      per_page: 20,
    });

    const lines: string[] = [];

    for (const item of response.data.items) {
      lines.push(`${item.path}`);
    }

    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "(no matches)\n",
      stderr: "",
      exitCode: 0,
    };
  }

  if (group === "api") {
    const endpoint = subcommand ?? "";
    const method = (getFlag(parsed, "--method", "-X") ?? "GET").toUpperCase();

    if (method !== "GET") {
      return {
        stdout: "",
        stderr: "gh api is read-only (GET) in Edge VFS. Use gh pr/issue/workflow commands for mutations.\n",
        exitCode: 1,
      };
    }

    const normalizedPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const response = await octokit.request(`GET ${normalizedPath}`);

    return { stdout: `${JSON.stringify(response.data, null, 2)}\n`, stderr: "", exitCode: 0 };
  }

  return {
    stdout: "",
    stderr: `Unsupported gh command: gh ${request.args.join(" ")}\n${getGhHelpText()}\n`,
    exitCode: 1,
  };
}

async function handlePrCommands(
  octokit: Octokit,
  owner: string,
  repo: string,
  subcommand: string | undefined,
  rest: ReadonlyArray<string>,
  parsed: ParsedFlags,
  request: GhRpcRequest,
): Promise<GhRpcResult> {
  if (subcommand === "list") {
    const stateValue = getFlag(parsed, "--state") ?? "open";
    const state = stateValue === "closed" || stateValue === "all" ? stateValue : "open";
    const limit = Number(getFlag(parsed, "--limit", "-L") ?? "15");

    const response = await octokit.rest.pulls.list({
      owner,
      repo,
      state,
      per_page: Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : 15)),
    });

    const lines: string[] = [];

    for (const pr of response.data) {
      lines.push(`#${pr.number}\t${pr.state.toUpperCase()}\t${pr.head.ref}\t${pr.title}`);
    }

    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "No pull requests match.\n",
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "view") {
    const prNumber = Number(rest[0]);

    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh pr view <number>\n", exitCode: 1 };
    }

    const response = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
    const pr = response.data;

    const lines = [
      `#${pr.number} ${pr.title}`,
      `state: ${pr.state} (draft: ${String(Boolean(pr.draft))})`,
      `branch: ${pr.head.ref} -> ${pr.base.ref}`,
      `author: ${pr.user?.login ?? "unknown"}`,
      `url: ${pr.html_url}`,
      "",
      pr.body ?? "",
    ];

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "create") {
    const title = getFlag(parsed, "--title", "-t");

    if (!title) {
      return { stdout: "", stderr: "gh pr create requires --title <title>\n", exitCode: 1 };
    }

    const body = getFlag(parsed, "--body", "-b") ?? "";
    const base = getFlag(parsed, "--base", "-B") ?? request.baseRef;
    const head = getFlag(parsed, "--head", "-H") ?? request.branch;
    const draft = hasFlag(parsed, "--draft", "-d");

    const response = await octokit.rest.pulls.create({
      owner,
      repo,
      title,
      body,
      base,
      head,
      draft,
    });

    return {
      stdout: `Created PR #${response.data.number}: ${response.data.html_url}\n`,
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "comment") {
    const prNumber = Number(rest[0]);
    const body = getFlag(parsed, "--body", "-b") ?? "";

    if (!Number.isInteger(prNumber) || prNumber <= 0 || body.length === 0) {
      return { stdout: "", stderr: "Usage: gh pr comment <number> --body <text>\n", exitCode: 1 };
    }

    const response = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });

    return { stdout: `Comment posted: ${response.data.html_url}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "edit") {
    const prNumber = Number(rest[0]);

    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh pr edit <number> [--title ...] [--body ...]\n", exitCode: 1 };
    }

    const title = getFlag(parsed, "--title", "-t");
    const body = getFlag(parsed, "--body", "-b");

    const response = await octokit.rest.pulls.update({
      owner,
      repo,
      pull_number: prNumber,
      title,
      body,
    });

    return { stdout: `Updated PR #${response.data.number}: ${response.data.html_url}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "diff") {
    const prNumber = Number(rest[0]);

    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh pr diff <number>\n", exitCode: 1 };
    }

    const response = await octokit.rest.pulls.listFiles({ owner, repo, pull_number: prNumber, per_page: 50 });
    const lines: string[] = [];

    for (const file of response.data) {
      lines.push(`--- ${file.filename} (+${file.additions} -${file.deletions})`);

      if (file.patch) {
        lines.push(file.patch);
      }
    }

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "checks") {
    const prNumber = Number(rest[0]);

    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh pr checks <number>\n", exitCode: 1 };
    }

    const prResponse = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });

    const checksResponse = await octokit.rest.checks.listForRef({
      owner,
      repo,
      ref: prResponse.data.head.sha,
      per_page: 50,
    });

    const lines: string[] = [];

    for (const check of checksResponse.data.check_runs) {
      lines.push(`${check.name}\t${check.status}\t${check.conclusion ?? "pending"}`);
    }

    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "No check runs found.\n",
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "merge") {
    const prNumber = Number(rest[0]);

    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh pr merge <number> [--squash|--merge|--rebase]\n", exitCode: 1 };
    }

    const mergeMethod = hasFlag(parsed, "--rebase")
      ? "rebase"
      : hasFlag(parsed, "--merge")
        ? "merge"
        : "squash";

    const response = await octokit.rest.pulls.merge({
      owner,
      repo,
      pull_number: prNumber,
      merge_method: mergeMethod,
    });

    return { stdout: `Merged PR #${prNumber}: ${response.data.message}\n`, stderr: "", exitCode: 0 };
  }

  return { stdout: "", stderr: `Unsupported gh pr subcommand: ${subcommand ?? "(none)"}\n`, exitCode: 1 };
}

async function handleRunCommands(
  octokit: Octokit,
  owner: string,
  repo: string,
  subcommand: string | undefined,
  rest: ReadonlyArray<string>,
  parsed: ParsedFlags,
): Promise<GhRpcResult> {
  if (subcommand === "list") {
    const limit = Number(getFlag(parsed, "--limit", "-L") ?? "10");

    const response = await octokit.rest.actions.listWorkflowRunsForRepo({
      owner,
      repo,
      per_page: Math.min(30, Math.max(1, Number.isFinite(limit) ? limit : 10)),
    });

    const lines: string[] = [];

    for (const run of response.data.workflow_runs) {
      lines.push(
        `${run.id}\t${run.status ?? "unknown"}\t${run.conclusion ?? "-"}\t${run.head_branch ?? "-"}\t${run.name ?? "workflow"}`,
      );
    }

    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "No workflow runs found.\n",
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "view") {
    const runId = Number(rest[0]);

    if (!Number.isInteger(runId) || runId <= 0) {
      return { stdout: "", stderr: "Usage: gh run view <run_id> [--log-failed]\n", exitCode: 1 };
    }

    const runResponse = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
    const run = runResponse.data;
    const jobsResponse = await octokit.rest.actions.listJobsForWorkflowRun({ owner, repo, run_id: runId });

    const lines = [
      `Run #${run.id}: ${run.name ?? "workflow"}`,
      `status: ${run.status ?? "unknown"} | conclusion: ${run.conclusion ?? "pending"}`,
      `branch: ${run.head_branch ?? "-"} | sha: ${run.head_sha.slice(0, 8)}`,
      `url: ${run.html_url}`,
    ];

    for (const job of jobsResponse.data.jobs) {
      lines.push(`  job: ${job.name} (${job.status}/${job.conclusion ?? "pending"})`);
    }

    if (hasFlag(parsed, "--log-failed")) {
      const failedJobs = jobsResponse.data.jobs.filter((job) => job.conclusion === "failure");

      for (const job of failedJobs.slice(0, 3)) {
        const logResponse = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
          owner,
          repo,
          job_id: job.id,
        });

        const rawText = String(logResponse.data);
        const boundedText = rawText.length > MAX_CI_LOG_BYTES ? rawText.slice(-MAX_CI_LOG_BYTES) : rawText;
        lines.push("", `--- Distilled log for ${job.name} ---`, distillCiLog(boundedText, { maxLines: 30 }));
      }
    }

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  return { stdout: "", stderr: `Unsupported gh run subcommand: ${subcommand ?? "(none)"}\n`, exitCode: 1 };
}

async function handleWorkflowCommands(
  octokit: Octokit,
  owner: string,
  repo: string,
  subcommand: string | undefined,
  rest: ReadonlyArray<string>,
  parsed: ParsedFlags,
  request: GhRpcRequest,
): Promise<GhRpcResult> {
  if (subcommand === "run") {
    const workflowId = rest[0];

    if (!workflowId) {
      return { stdout: "", stderr: "Usage: gh workflow run <workflow-file> [--ref <branch>]\n", exitCode: 1 };
    }

    const ref = getFlag(parsed, "--ref", "-r") ?? request.baseRef;
    await octokit.rest.actions.createWorkflowDispatch({
      owner,
      repo,
      workflow_id: workflowId,
      ref,
    });

    return { stdout: `Dispatched workflow ${workflowId} on ref ${ref}\n`, stderr: "", exitCode: 0 };
  }

  return { stdout: "", stderr: `Unsupported gh workflow subcommand: ${subcommand ?? "(none)"}\n`, exitCode: 1 };
}

async function handleIssueCommands(
  octokit: Octokit,
  owner: string,
  repo: string,
  subcommand: string | undefined,
  rest: ReadonlyArray<string>,
  parsed: ParsedFlags,
): Promise<GhRpcResult> {
  if (subcommand === "list") {
    const limit = Number(getFlag(parsed, "--limit", "-L") ?? "15");

    const response = await octokit.rest.issues.listForRepo({
      owner,
      repo,
      state: "open",
      per_page: Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : 15)),
    });

    const lines: string[] = [];

    for (const issue of response.data) {
      if (!issue.pull_request) {
        lines.push(`#${issue.number}\t${issue.title}`);
      }
    }

    return {
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "No open issues.\n",
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "view") {
    const issueNumber = Number(rest[0]);

    if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
      return { stdout: "", stderr: "Usage: gh issue view <number>\n", exitCode: 1 };
    }

    const response = await octokit.rest.issues.get({ owner, repo, issue_number: issueNumber });
    const issue = response.data;

    const lines = [
      `#${issue.number} ${issue.title}`,
      `state: ${issue.state} | author: ${issue.user?.login ?? "unknown"}`,
      `url: ${issue.html_url}`,
      "",
      issue.body ?? "",
    ];

    return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
  }

  if (subcommand === "create") {
    const title = getFlag(parsed, "--title", "-t");

    if (!title) {
      return { stdout: "", stderr: "Usage: gh issue create --title <title> [--body <text>]\n", exitCode: 1 };
    }

    const body = getFlag(parsed, "--body", "-b") ?? "";

    const response = await octokit.rest.issues.create({
      owner,
      repo,
      title,
      body,
    });

    return {
      stdout: `Created issue #${response.data.number}: ${response.data.html_url}\n`,
      stderr: "",
      exitCode: 0,
    };
  }

  if (subcommand === "comment") {
    const issueNumber = Number(rest[0]);
    const body = getFlag(parsed, "--body", "-b") ?? "";

    if (!Number.isInteger(issueNumber) || issueNumber <= 0 || body.length === 0) {
      return { stdout: "", stderr: "Usage: gh issue comment <number> --body <text>\n", exitCode: 1 };
    }

    const response = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });

    return { stdout: `Comment posted: ${response.data.html_url}\n`, stderr: "", exitCode: 0 };
  }

  return { stdout: "", stderr: `Unsupported gh issue subcommand: ${subcommand ?? "(none)"}\n`, exitCode: 1 };
}
