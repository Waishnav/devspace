# devspace-runner

The daemon that serves DevSpace workspaces from inside a GitHub Codespace
(`docs/v2-plan.md`, section 5, Mode 2). While the Codespace is awake it holds
the authoritative copy of each workspace's files: one `handoff_in` on wake,
one `handoff_out` before stop, and no sync around individual commands.

It dials out to DevSpace over a WebSocket and never listens on a port. The
wire protocol lives in `@devspace/core` (`runner-protocol.ts`) so the
Durable Object on the other side parses the same frames.

## Build

```sh
pnpm --filter @devspace/runner build   # -> dist/devspace-runner.mjs
```

The output is one self-contained ES module with no runtime dependencies
beyond Node 22.19+ and `git` 2.42+ (older git ignores `GIT_ATTR_SOURCE`, so
`.gitattributes` eol rules could normalize the bytes a handoff reports).

## How it gets into a Codespace

GitHub has no exec API, so DevSpace starts the runner from the devcontainer
lifecycle without changing the user's repository (`apps/mcp/src/runner-bootstrap.ts`):
the Codespace is created from DevSpace's own branch `devspace-codespace/runner`
(the default branch plus `.devcontainer/devspace/devcontainer.json`, or the
repository's own file at that path when it has one). Its `postStartCommand`
fetches `/runner/start.sh` from the Worker in a login shell, which installs
Node 22 if the image's is older, installs ripgrep if missing, downloads
`/runner/devspace-runner.mjs` and starts the runner detached with
`DEVSPACE_RUNNER_TOKEN=$GITHUB_TOKEN`. The build also writes
`dist/devspace-runner.bundle.txt`, the same bytes the Worker imports as text.

## Run

```sh
DEVSPACE_RUNNER_TOKEN=$GITHUB_TOKEN \
CODESPACE_NAME=... GITHUB_REPOSITORY=owner/name \
node devspace-runner.mjs
```

`CODESPACE_NAME` and `GITHUB_REPOSITORY` are set by GitHub inside every
Codespace. Optional: `DEVSPACE_RUNNER_URL` (default
`wss://mcp.devspace.run/api/runner/ws`; plain `ws://` only for localhost),
`DEVSPACE_REPO_DIR` (default: the current directory), and
`DEVSPACE_RUNNER_IDLE_MINUTES` (default 90, longer than the longest idle stop
DevSpace allows). The runner exits 0 when DevSpace shuts it down, when it goes
idle, or on a signal, and its supervisor does not restart a clean exit; it
restarts the runner only after a crash.

Worktrees live in `<repo>/.devspace/worktrees/<workspaceId>` (at most 10),
with state in `<repo>/.devspace/state.json`. `.devspace/` is added to the
repository's `info/exclude`, never to a tracked `.gitignore`.

Commands run as `bash -lc` with `CI=true`, in their own process group, and
without `DEVSPACE_RUNNER_TOKEN` in their environment.
