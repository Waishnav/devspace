import { DEVSPACE_DEVCONTAINER_PATH, parseRepoFullName } from "@devspace/core";
import { createWorkerOctokit } from "@devspace/github";
import runnerBundle from "@devspace/runner/bundle";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";

/**
 * How the runner gets into a Codespace without changing the user's repository.
 *
 * GitHub has no exec API, so the runner starts from the devcontainer lifecycle:
 * 1. Unless the repository carries its own `.devcontainer/devspace/devcontainer.json` (authored by
 *    the devspace-setup skill), DevSpace force-updates its own branch `devspace-codespace/runner`:
 *    the default branch's head plus one file, a devcontainer definition on GitHub's default image.
 *    The Codespace is created from that branch with that definition. DevSpace already pushes its
 *    own refs (`devspace/*`, `devspace-verify/*`); this is one more, never a working branch.
 * 2. The definition's `postStartCommand` runs, on every start, in a login shell (the only place
 *    GitHub puts the Codespace's `GITHUB_TOKEN`): it fetches `/runner/start.sh` from the Worker.
 * 3. `start.sh` makes sure Node 22.19+ is there (the default image had Node 24.22 and git 2.56
 *    when checked; an older Node, as in a repository's own image, is installed under
 *    `~/.devspace-runner`), downloads `/runner/devspace-runner.mjs`, and starts the runner
 *    detached, with `DEVSPACE_RUNNER_TOKEN=$GITHUB_TOKEN`, dialing the runner WebSocket URL.
 */

/** DevSpace's own branch carrying the devcontainer definition; never a working branch. */
export const RUNNER_BOOTSTRAP_BRANCH = "devspace-codespace/runner";

export const RUNNER_BUNDLE_PATH = "/runner/devspace-runner.mjs";
export const RUNNER_START_SCRIPT_PATH = "/runner/start.sh";

/** The URL the runner dials: `RUNNER_WS_URL`, or the Worker's own public URL. */
export function runnerWebSocketUrl(env: Pick<WorkerEnv, "MCP_PUBLIC_URL" | "RUNNER_WS_URL">): string {
  const configured = env.RUNNER_WS_URL?.trim();

  if (configured) {
    return configured;
  }

  const base = new URL(env.MCP_PUBLIC_URL);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  base.pathname = "/api/runner/ws";
  base.search = "";

  return base.toString();
}

/** Where a Codespace fetches the bootstrap script and bundle: the same host as the WebSocket. */
export function runnerPublicBase(env: Pick<WorkerEnv, "MCP_PUBLIC_URL" | "RUNNER_WS_URL">): string {
  const url = new URL(runnerWebSocketUrl(env));
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";

  return url.origin;
}

export function runnerBundleResponse(): Response {
  return new Response(runnerBundle, {
    headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Single-quoted for bash; the values come from configuration, never from a request. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function runnerStartScript(env: Pick<WorkerEnv, "MCP_PUBLIC_URL" | "RUNNER_WS_URL">): string {
  const base = runnerPublicBase(env);

  return `#!/usr/bin/env bash
# DevSpace runner bootstrap. Run by the devcontainer's postStartCommand, in a login shell, on
# every Codespace start. Logs to ~/.devspace-runner/runner.log.
set -u
base=${shellQuote(base)}
ws=${shellQuote(runnerWebSocketUrl(env))}
dir="$HOME/.devspace-runner"
mkdir -p "$dir"
log="$dir/runner.log"
exec >>"$log" 2>&1
echo "[bootstrap] $(date -u +%FT%TZ) start (node: $(node --version 2>/dev/null || echo none), $(git --version 2>/dev/null || echo 'no git'))"

if [ -z "\${GITHUB_TOKEN:-}" ] || [ -z "\${CODESPACE_NAME:-}" ] || [ -z "\${GITHUB_REPOSITORY:-}" ]; then
  echo "[bootstrap] GITHUB_TOKEN, CODESPACE_NAME or GITHUB_REPOSITORY is missing; is this a Codespace login shell?"
  exit 1
fi

node_ok() {
  "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' 2>/dev/null
}

node_bin="$(command -v node || true)"
if [ -z "$node_bin" ] || ! node_ok "$node_bin"; then
  node_bin="$dir/node/bin/node"
  if ! [ -x "$node_bin" ] || ! node_ok "$node_bin"; then
    case "$(uname -m)" in
      x86_64) arch=x64 ;;
      aarch64|arm64) arch=arm64 ;;
      *) echo "[bootstrap] unsupported architecture $(uname -m)"; exit 1 ;;
    esac
    echo "[bootstrap] installing Node 22 ($arch) under $dir/node"
    sums="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt)" || exit 1
    line="$(printf '%s\\n' "$sums" | grep " node-v22[.0-9]*-linux-$arch.tar.xz$" | head -n 1)"
    file="\${line##* }"
    [ -n "$file" ] || { echo "[bootstrap] no Node 22 build for $arch"; exit 1; }
    curl -fsSL "https://nodejs.org/dist/latest-v22.x/$file" -o "$dir/$file" || exit 1
    (cd "$dir" && printf '%s\\n' "$line" | sha256sum -c -) || { echo "[bootstrap] Node checksum mismatch"; exit 1; }
    rm -rf "$dir/node" && mkdir -p "$dir/node" && tar -xJf "$dir/$file" -C "$dir/node" --strip-components=1 && rm -f "$dir/$file"
    node_ok "$node_bin" || { echo "[bootstrap] installed Node does not run"; exit 1; }
  fi
fi

# The edge shell has rg, so agents use it; not every image does. A pinned, checksummed static
# build goes in ~/.local/bin, which login shells (the runner runs commands with bash -lc) put on PATH.
if ! command -v rg >/dev/null 2>&1; then
  case "$(uname -m)" in
    x86_64) rg_target=x86_64-unknown-linux-musl; rg_sum=4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e ;;
    aarch64|arm64) rg_target=aarch64-unknown-linux-gnu; rg_sum=c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f ;;
    *) rg_target="" ;;
  esac
  if [ -n "$rg_target" ]; then
    rg_file="ripgrep-14.1.1-$rg_target.tar.gz"
    if curl -fsSL "https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/$rg_file" -o "$dir/$rg_file" \
      && (cd "$dir" && echo "$rg_sum  $rg_file" | sha256sum -c - >/dev/null); then
      mkdir -p "$HOME/.local/bin" && tar -xzf "$dir/$rg_file" -C "$dir" && cp "$dir/\${rg_file%.tar.gz}/rg" "$HOME/.local/bin/rg"
      echo "[bootstrap] installed rg 14.1.1"
    else
      echo "[bootstrap] could not install rg; commands that use it will fail"
    fi
    rm -rf "$dir/$rg_file" "$dir/\${rg_file%.tar.gz}"
  fi
fi
export PATH="$HOME/.local/bin:$PATH"

curl -fsSL "$base${RUNNER_BUNDLE_PATH}" -o "$dir/devspace-runner.mjs.tmp" && mv "$dir/devspace-runner.mjs.tmp" "$dir/devspace-runner.mjs" || {
  echo "[bootstrap] could not download the runner from $base"
  exit 1
}

if pgrep -f "$dir/devspace-runner.mjs" >/dev/null 2>&1; then
  echo "[bootstrap] a runner is already running"
  exit 0
fi

repo_dir="\${CODESPACE_VSCODE_FOLDER:-/workspaces/\${GITHUB_REPOSITORY#*/}}"
cd "$repo_dir" || { echo "[bootstrap] no checkout at $repo_dir"; exit 1; }
DEVSPACE_RUNNER_TOKEN="$GITHUB_TOKEN" DEVSPACE_RUNNER_URL="$ws" DEVSPACE_REPO_DIR="$repo_dir" \\
  nohup setsid "$node_bin" "$dir/devspace-runner.mjs" </dev/null >>"$log" 2>&1 &
echo "[bootstrap] runner started (pid $!, $("$node_bin" --version))"
`;
}

export function runnerDevcontainer(env: Pick<WorkerEnv, "MCP_PUBLIC_URL" | "RUNNER_WS_URL">): string {
  const script = `${runnerPublicBase(env)}${RUNNER_START_SCRIPT_PATH}`;

  return `${JSON.stringify(
    {
      name: "DevSpace",
      // No image: GitHub then uses its default Codespaces image, which its hosts have cached.
      // Measured live: Available in ~20s, against ~8 minutes when the same image is named
      // explicitly (mcr.microsoft.com/devcontainers/universal:2 is pulled, and ships Node 22.15).
      // A login shell: GitHub puts GITHUB_TOKEN only there.
      postStartCommand: `bash -lc 'curl -fsSL ${script} | bash'`,
    },
    null,
    2,
  )}\n`;
}

export type BootstrapRefResult =
  | { readonly ok: true; readonly ref: string; readonly devcontainerPath: string; readonly source: "repository" | "devspace" }
  | { readonly ok: false; readonly error: string };

/** What Octokit throws for an HTTP failure; parsed, never assumed. */
const HttpError = z.object({ status: z.number() });

type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: number | undefined };

async function attempt<T>(call: Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await call };
  } catch (error) {
    return { ok: false, status: HttpError.safeParse(error).data?.status };
  }
}

function refused(step: string, status: number | undefined): BootstrapRefResult {
  return { ok: false, error: `GitHub refused to prepare the Codespace branch (${step}${status === undefined ? "" : `, HTTP ${status}`}).` };
}

/**
 * The branch and devcontainer a Codespace for `repo` is created from. At most 8 GitHub calls;
 * failures are returned, never thrown.
 */
export async function ensureBootstrapRef(env: Pick<WorkerEnv, "MCP_PUBLIC_URL" | "RUNNER_WS_URL">, token: string, repoFullName: string): Promise<BootstrapRefResult> {
  const parsed = parseRepoFullName(repoFullName);

  if (!parsed) {
    return { ok: false, error: `Invalid repository "${repoFullName}".` };
  }

  const octokit = createWorkerOctokit(token);
  const repo = { owner: parsed.owner, repo: parsed.name };

  const info = await attempt(octokit.rest.repos.get(repo));

  if (!info.ok) {
    return refused("repository", info.status);
  }

  const defaultBranch = info.value.data.default_branch;

  // The repository's own definition wins: it knows how to build the project.
  const own = await attempt(octokit.rest.repos.getContent({ ...repo, path: DEVSPACE_DEVCONTAINER_PATH, ref: defaultBranch }));

  if (own.ok) {
    return { ok: true, ref: defaultBranch, devcontainerPath: DEVSPACE_DEVCONTAINER_PATH, source: "repository" };
  }

  if (own.status !== 404) {
    return refused("devcontainer lookup", own.status);
  }

  const head = await attempt(octokit.rest.git.getRef({ ...repo, ref: `heads/${defaultBranch}` }));

  if (!head.ok) {
    return refused("default branch", head.status);
  }

  const headSha = head.value.data.object.sha;
  const headCommit = await attempt(octokit.rest.git.getCommit({ ...repo, commit_sha: headSha }));

  if (!headCommit.ok) {
    return refused("head commit", headCommit.status);
  }

  const tree = await attempt(
    octokit.rest.git.createTree({
      ...repo,
      base_tree: headCommit.value.data.tree.sha,
      tree: [{ path: DEVSPACE_DEVCONTAINER_PATH, mode: "100644", type: "blob", content: runnerDevcontainer(env) }],
    }),
  );

  if (!tree.ok) {
    return refused("tree", tree.status);
  }

  const commit = await attempt(
    octokit.rest.git.createCommit({
      ...repo,
      message: "DevSpace: devcontainer that starts devspace-runner\n\nDevSpace-owned branch used only to create its Codespace.",
      tree: tree.value.data.sha,
      parents: [headSha],
    }),
  );

  if (!commit.ok) {
    return refused("commit", commit.status);
  }

  const sha = commit.value.data.sha;
  const updated = await attempt(octokit.rest.git.updateRef({ ...repo, ref: `heads/${RUNNER_BOOTSTRAP_BRANCH}`, sha, force: true }));

  // 422 "Reference does not exist": the first Codespace for this repository.
  if (!updated.ok) {
    if (updated.status !== 422 && updated.status !== 404) {
      return refused("branch update", updated.status);
    }

    const created = await attempt(octokit.rest.git.createRef({ ...repo, ref: `refs/heads/${RUNNER_BOOTSTRAP_BRANCH}`, sha }));

    if (!created.ok) {
      return refused("branch create", created.status);
    }
  }

  return { ok: true, ref: RUNNER_BOOTSTRAP_BRANCH, devcontainerPath: DEVSPACE_DEVCONTAINER_PATH, source: "devspace" };
}

/** Best-effort removal of DevSpace's bootstrap branch, when the Codespace is deleted. */
export async function deleteBootstrapRef(token: string, repoFullName: string): Promise<void> {
  const parsed = parseRepoFullName(repoFullName);

  if (!parsed) {
    return;
  }

  await attempt(createWorkerOctokit(token).rest.git.deleteRef({ owner: parsed.owner, repo: parsed.name, ref: `heads/${RUNNER_BOOTSTRAP_BRANCH}` }));
}
