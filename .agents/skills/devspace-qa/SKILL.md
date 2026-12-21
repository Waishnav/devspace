---
name: devspace-qa
description: Reproducible browser and MCP QA for DevSpace v2 feature worktrees. Use to verify a change in the web dashboard or the MCP Worker, take screenshots or recordings, test signed-in (owner) and signed-out (anonymous) flows, or call MCP tools as a real host would after OAuth.
---

# DevSpace QA

## Invariants
- Test inside the feature worktree itself. Never check the feature branch out in the primary checkout (`~/personal/devspace`), and only read from it.
- Use this worktree's exact local origins (`http://127.0.0.1:<port>`) as `pnpm qa:dev` prints them. Ports 7677 and 7678 belong to the primary checkout and are tunneled publicly: never bind them, and never use the tunnel URLs (`*.devspace.run`) or a deployed URL. The one exception is live Codespace QA (section 6), and only when the task explicitly hands you port 7677.
- Use the synthetic sessions from `qa:browser` and `qa:mcp`, not personal browser state. The `owner` persona is the GitHub-linked user already in the seeded local D1, so GitHub calls use that user's real app user token.
- Only mutate the fixture repository, `DEVSPACE_QA_REPOSITORY` (default `Waishnav/devspace-test-env`). Read-only use of other repositories, such as `Waishnav/devspace`, is fine.
- Never print tokens, cookies or secrets, in output, logs or reports.
- Evidence (screenshots, recordings, MCP transcripts) goes under the gitignored `qa/` at the worktree root. Never commit it.

## 1. Prepare the worktree (once per worktree)
```bash
pnpm install
pnpm dev:seed
```
Copies the primary checkout's `apps/mcp/.wrangler/state` (local D1 and Durable Objects), writes `apps/mcp/.dev.vars` and `apps/web/.env.local` with loopback origins on free ports and a `DEVSPACE_QA_BOOTSTRAP_SECRET` unique to this worktree, and applies D1 migrations. Safe to re-run: it keeps this worktree's state, ports and secret. `pnpm dev:seed --reset` recopies the state from the primary checkout; stop this worktree's servers first, and only reset when asked or when the state is unusable.

## 2. Start the servers
```bash
pnpm qa:dev     # run in the background; prints "QA dev servers ready (pid N)", MCP and App origins
```
Runs `wrangler dev` (MCP Worker) and `vite dev` (web) on the seeded ports. Stop it with `kill <pid>` using the pid from the ready line, not the `pnpm` wrapper's (pnpm may not forward signals); that stops both servers. Restart it after editing `.dev.vars`.

## 3. Browser QA (`qa:browser` + `agent-browser`)
```bash
pnpm qa:browser -- --app-url http://127.0.0.1:<web-port> --persona owner [--run-id <label>] [--json]
pnpm qa:browser -- --app-url http://127.0.0.1:<web-port> --persona anonymous
```
`owner` lands on the dashboard signed in; `anonymous` lands on `/login`. With `--json`, the last line is a summary with `session`; it never contains tokens. Drive the session:
```bash
agent-browser skills get core          # also `dogfood` for exploratory testing
agent-browser --session "$SESSION" snapshot -i
agent-browser --session "$SESSION" click @e16
agent-browser --session "$SESSION" errors
agent-browser --session "$SESSION" screenshot ./qa/repos.png
agent-browser --session "$SESSION" record start ./qa/repro.webm --cursor
agent-browser --session "$SESSION" record stop
agent-browser --session "$SESSION" close     # close only your own sessions
```

## 4. MCP QA (`qa:mcp`)
A scripted host: the official MCP SDK client runs the real OAuth flow (discovery, dynamic client registration, authorize with `resource=<mcp url>` and PKCE, consent, token exchange) as the owner, then calls tools.
```bash
pnpm qa:mcp -- tools                                         # one line per tool: name + argument JSON Schema
pnpm qa:mcp -- call list_repos '{"limit":50}'
pnpm qa:mcp -- run apps/mcp/qa/scenarios/smoke.json                           # on the fixture
pnpm qa:mcp -- run apps/mcp/qa/scenarios/smoke.json --var repo=Waishnav/devspace   # read-only elsewhere
```
Origins default to the seeded ones; `--mcp-url`/`--app-url` must match them. A scenario is `{ name, vars?, steps: [{ tool, args, expect?: { isError?, contains?: [] } }] }`; `{{name}}` fills from `vars`, `--var name=value`, `repo` (the fixture) and `workspace_id` (set by the last `open_workspace`). Read a tool's arguments from `tools` before calling it (for example, `edit` takes `edits: [{ old_text, new_text }]`). Only `list_repos`, `open_workspace`, `read` and `show_changes` run anywhere; every other tool, including any `qa:mcp` does not know yet, is refused unless its `workspace_id` was opened on the fixture earlier in the same run. Evidence, redacted, goes to `qa/mcp/<run-id>/` (`--out <dir>` to change it). `--json` prints a summary. Every QA command takes `--help`.

## 5. Worker REST API (`qa:api`)
Calls the Worker's REST routes as the `owner` persona, the way the dashboard does, and prints the status and redacted JSON:
```bash
pnpm qa:api -- GET /api/repos/Waishnav/devspace-test-env/codespace
pnpm qa:api -- PATCH /api/repos/Waishnav/devspace-test-env/settings '{"computeMode":"codespace"}'
pnpm qa:api -- DELETE /api/workspaces/<workspace_id>
```

## 6. Live Codespace QA
Codespace mode needs a real Codespace to dial back into this worktree's Worker. Only on the fixture, only when the task says Codespace spend is approved, and only if you were given port 7677.
1. A user-owned Cloudflare tunnel maps `https://local-mcp.devspace.run` to `localhost:7677`. Never touch `~/.cloudflared` or the tunnel process. Check that nothing listens on 7677 first (`ss -ltnp | grep 7677`).
2. Keep the Worker on its seeded loopback port, so `qa:mcp`, `qa:api` and the bootstrap (which refuses tunneled requests) keep working. Append to `apps/mcp/.dev.vars`, and remove these lines afterwards:
   ```
   RUNNER_WS_URL=wss://local-mcp.devspace.run/api/runner/ws
   CODESPACES_ENABLED=true
   AUTONOMOUS_JOBS_ENABLED=true   # only to test the idle alarm
   ```
3. `pnpm qa:dev` (it builds the runner bundle first), then forward 7677 to the Worker on loopback only: a few lines of `node:net` listening on `127.0.0.1:7677` and `::1:7677`, piping to `127.0.0.1:<mcp-port>`, kept in your scratchpad. Check `curl https://local-mcp.devspace.run/health` and `curl -I https://local-mcp.devspace.run/runner/devspace-runner.mjs`.
4. `pnpm qa:api -- PATCH .../settings '{"computeMode":"codespace","codespaceMachine":"basicLinux32gb"}'`. Settings such as idle minutes apply at the Codespace's next start.
5. Drive it through `qa:mcp`. A tool call waits about 20 seconds; while the Codespace boots it answers "Waking ... Nothing has run yet": run the same call again. A new Codespace takes about a minute to its runner, a stopped one about 40 seconds. Commands that outlast the wait return `devspace exec --resume <exec_id>`. Timings are in the Worker log as `codespace.wake`, `codespace.handoff_in`, `codespace.exec` and `machine.*` lines; `pnpm telemetry:report <log>` reads them.
6. Editing Worker source hot-reloads wrangler, which drops the runner's WebSocket (it reconnects in seconds) and fails any call in flight. Do not edit mid-step.

Debugging (never the product's path):
- `gh codespace list`, `gh codespace logs -c <name>` (the creation log, including the `postStartCommand` run), and `gh codespace ssh -c <name> -- 'tail -50 ~/.devspace-runner/runner.log'` (bootstrap, supervisor and runner lines).
- Inside the Codespace: the checkout is `/workspaces/<repo>`, worktrees are `/workspaces/<repo>/.devspace/worktrees/<workspace_id>` (state in `.devspace/state.json`), and the runner runs under `bash ~/.devspace-runner/supervise.sh`, which restarts it whenever it exits.
- To kill the runner, kill it by pid (`ps -eo pid,args | grep devspace-runner.mjs`, then `kill <pid>`): `pkill -f devspace-runner` over `gh codespace ssh` matches the ssh session's own command line and kills that too. Never run `pkill -f` on this machine.
- `AUTONOMOUS_JOBS_ENABLED`, `CODESPACES_ENABLED` and `RUNNER_WS_URL` from `.dev.vars` print as `(hidden)` in wrangler's startup output (it treats `.dev.vars` as secrets); that is expected, the values apply.
- What the dashboard sees: `pnpm qa:api -- GET /api/workspaces/<id>/status` (`filesHeldBy`, `ownership.reason`, `ownership.unsynced`), `.../diff` (the last synced state, with `codespaceHasNewerChanges`), and `GET /api/repos/<owner>/<name>/codespace`. None of them starts a Codespace.

Clean up always, including after a failure:
- `pnpm qa:api -- DELETE /api/workspaces/<id>` for each workspace, then `pnpm qa:api -- DELETE /api/repos/Waishnav/devspace-test-env/codespace` (add `'{"discardCodespaceChanges":true}'` if it refuses). This also deletes the `devspace-codespace/runner` branch.
- `gh codespace list` must be empty; delete a leftover DevSpace Codespace (display name `devspace-runner`) with `gh codespace delete -c <name>`.
- No `devspace/*`, `devspace-verify/*` or `devspace-codespace/*` branches on the fixture: `gh api repos/Waishnav/devspace-test-env/git/matching-refs/heads/devspace`. A working branch you pushed survives workspace delete by design; delete it with `gh api -X DELETE repos/Waishnav/devspace-test-env/git/refs/heads/<branch>`.
- Compute mode back to `ci`, your servers and forwarder stopped, port 7677 free, the `.dev.vars` lines removed.

## Troubleshooting
Both QA scripts sign in through the Worker's `POST /api/dev/qa/bootstrap`, sending the worktree's secret in the `x-devspace-qa-secret` header.
- Bootstrap `404`: the Worker is not this worktree's dev server, or it started before `dev:seed` wrote the secret. Restart `pnpm qa:dev`.
- Bootstrap `403`: the request was not local (it had `cf-ray`, a public `cf-connecting-ip`, or a tunnel hostname). Call the loopback origin directly.
- "GitHub App is not installed on Waishnav/devspace-test-env": the user has to install the app on the fixture (the message has the link). Do not work around it with another repository for mutations.
- "No GitHub-linked user" or a rejected token: the user signs in with GitHub once in the primary checkout, then run `pnpm dev:seed --reset`.

## Production boundary
The bootstrap route exists only in builds where wrangler's `define` sets `__DEVSPACE_QA_BOOTSTRAP__` true; the top level (local `wrangler dev`) and the `preview` environment set it true, and `production` sets it false, which strips the code from the bundle. A deployed preview would therefore bundle the bootstrap; its runtime guards (loopback `MCP_PUBLIC_URL`, local request, secret) still apply. `pnpm --filter @devspace/mcp check:qa-boundary` (part of `pnpm lint`) builds both and fails if the production bundle contains it.

## Report
State the worktree and commit, the exact origins, the persona, which repository was mutated (if any), and the evidence paths under `qa/`.
