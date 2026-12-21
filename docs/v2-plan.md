# DevSpace v2 architecture and build plan

## 1. Thesis and product positioning

Hosted coding agents and cloud IDEs usually boot an always-on Linux VM per task, duplicate CI inside it, and bundle a proprietary agent loop and LLM subscription. That drives high COGS and locks users into one model vendor.

DevSpace v2 takes the opposite bet:

- **Host stays orchestrator, zero bundled LLM:** Users connect the AI they already pay for (ChatGPT, Claude, Gemini, Grok) to DevSpace over remote MCP + OAuth 2.1.
- **Cheap text I/O runs on Cloudflare's edge:** Reading, editing, grepping, diffing, `git`, and `gh` run in a SQLite-backed Virtual Filesystem inside a Cloudflare Durable Object (`@cloudflare/computer` + `just-bash` + `isomorphic-git`) at millisecond latency and near-zero idle cost.
- **Heavy compute runs on the user's GitHub infrastructure in two modes:**
  1. **GitHub Actions CI mode (`ci`, default):** Zero idle compute. `devspace verify` pushes dirty deltas to an ephemeral shadow branch, dispatches the repo's verification workflow (with named targets or an optional `--cmd` input), and returns distilled output.
  2. **Pooled GitHub Codespaces mode (`codespace`, opt-in per repo):** One lazily started, pooled Codespace per `(user, repo)` connected back to Cloudflare over a hibernatable WebSocket. While it is running it owns the files and every tool call runs there on real bash and git; while it is stopped the Edge VFS serves reads, planning, and small edits. 5-minute idle auto-stop, and automatic deletion after 3 to 7 days of inactivity.
- **Agent-authored onboarding:** Instead of brittle static YAML generators, a built-in virtual skill (`.devspace/skills/devspace-setup.md`) teaches the user's own AI to inspect the repo and open a PR adding `.github/workflows/devspace-verify.yml`, optional `.devcontainer/devspace/devcontainer.json`, and `AGENTS.md` guidance.
- **Target ICP:** Individuals and engineering teams (not heavyweight enterprise SAML/SCIM).

### Evidence from real usage (replay of 11 weeks of local agent sessions, Oct 3 to Dec 21, 2026)

195k shell commands plus reads, edits, and searches across 2,039 agent threads were classified against the shim surface on `feat/v2`. These agents had an unrestricted local shell, so this is a baseline for unconstrained behavior, not a prediction of how agents behave once told the rules.

- **Call mix:** 34% of workspace tool calls are served by the Edge VFS as built, 21% are cheap but outside it (unsupported `git`/`gh` forms, `node_modules`, files outside the repo), 7% are inline python/node snippets, 7% are one-shot verification, and 31% need a live Linux box or a browser.
- **Cheap and heavy are interleaved, not phased:** the median gap between two machine-needing calls is 7 seconds, and a thread makes a median of 5 cheap calls (3.5% of its active time) before the first one. With a 5-minute idle stop the machine is on for about 100% of agent-active time.
- **Idle time is where the saving is:** no agent run was in progress for 65% of the wall clock, and a pooled Codespace per repo would be on for 11 to 22% of it.
- **CI cannot be the edit-run loop:** a median of 134 verification runs per active day, with a local median of 12 seconds each.

These findings drive two choices below: the awake side owns the files (section 5), and CI mode is the gate before a PR, not the default loop.

---

## 2. Monorepo and technical stack

Lean pnpm + Turborepo monorepo:

```text
apps/
  web/              # TanStack Start + Better Auth client + shadcn/ui on Cloudflare Workers
                    # (GitHub sign-in, orgs/teams, repo compute mode, warm Codespace controls, diff viewer)
  mcp/              # Cloudflare Worker (Hono) + Durable Objects (WorkspaceDO, RepoRunnerDO)
                    # + remote Streamable HTTP MCP server + Better Auth OAuth 2.1 + GitHub webhooks
  cli/              # Existing v1.1.1 local daemon moved intact (untouched, optional local backend)
packages/
  core/             # Shared types, Effect 4 errors & ComputeBackend contract, applyEdits,
                    # O(D) diffing, CI log distiller, cost-safety limits, devspace-setup skill
  db/               # Drizzle ORM schema & D1 migrations (auth, orgs, OAuth, repos, workspaces, verify runs, runners)
  auth/             # Better Auth + organization plugin + @better-auth/oauth-provider + Personal Org hook
  github/           # Effect-wrapped Octokit gateway: repo hydration, host-RPC gh CLI,
                    # shadow-ref push, Actions dispatch/polling, Codespaces REST lifecycle & user secrets
  runner/           # (Phase 2) Outbound WebSocket daemon (`devspace-runner`): file ops and exec in pooled Codespaces
  ui/               # (Later) Shared @pierre/diffs review cards & MCP ext-app UI extracted from v1
```

### Key technical decisions
- **Effect 4 in v2 packages:** Use `effect` (`4.x`) for typed errors (`Data.TaggedError`) and the `ComputeBackend` service/Layer boundary in `packages/core`. Do not migrate legacy `apps/cli`.
- **SQLite Durable Objects with typed RPC:** `WorkspaceDO` and `RepoRunnerDO` expose typed DO RPC methods (`compatibility_date >= 2024-04-03`) accessed via `getByName()` with `locationHint: "enam"`, tested in real `workerd` via `@cloudflare/vitest-plugin`.
- **Linting and storage:** `oxlint` (including repo `anti-slop` rules), Drizzle ORM on D1 for control-plane state, DO SQLite via `@cloudflare/computer` (`@cloudflare/dofs`) for per-workspace VFS state.

---

## 3. Multi-tenancy, auth, and GitHub permissions

Better Auth `organization()` + `@better-auth/oauth-provider` power solo users and teams on one schema from day one:

- **Personal Org by default:** First GitHub sign-in auto-creates a Personal Org (`user.create.after` hook in `packages/auth`). Teams create shared orgs and invite members.
- **Org-scoped resources:** `github_installations`, `repos`, `workspaces`, `verify_runs`, and `repo_runners` carry `organizationId`.
- **3-role RBAC:** `owner` and `admin` manage GitHub App installations, org settings, and repo guardrails; `member` opens workspaces, edits in VFS, runs verification/compute, and opens PRs on repos they can access on GitHub.
- **Tenant-scoped DO routing:** `WorkspaceDO` is keyed by `${organizationId}:${workspaceId}` and enforces `organizationId` inside every RPC method.

### GitHub access: one GitHub App for sign-in and repository access

Sign-in goes through a GitHub App, not a classic OAuth App. A classic OAuth token with the `repo` scope reaches every repository the user can access, with no per-repository choice; a GitHub App's user token (`ghu_*`) reaches only the repositories the app is installed on, and its permissions are fixed on the app instead of requested as scopes.

| Concern | Credential | Reason |
| :--- | :--- | :--- |
| Sign-in, `git push`, `devspace verify`, `gh`, Codespaces lifecycle | **Member's GitHub App user token** (`ghu_*`) | Enforces GitHub's real per-user permissions, human commit/PR authorship, CODEOWNERS, and per-user Codespace ownership, limited to installed repositories. |
| Installation state, webhook verification | **The app's installation** | An owner or admin installs the app and picks repositories; DevSpace links the installation to the organization. |

- **Sign-in and repository access are separate steps.** Authorizing the app only proves identity; repositories are granted when the app is installed, where the user picks all or selected repositories.
- **User tokens must not expire (for now).** GitHub App user tokens expire after 8 hours when the app has "Expire user authorization tokens" turned on, and nothing in v2 refreshes them: every stored `ghu_*` token (push, verify, Codespaces lifecycle, the idle stop) would stop working mid-session. Until refresh-token rotation is implemented, the app must have that setting turned **off**.
- **Repository listing goes through installations.** `/user/repos` returns every public repository for an app user token, so `list_repos` and the dashboard list the user's installations instead.
- **App permissions:** Contents, Pull requests, Issues, Actions, Workflows (read and write); Metadata, Checks, Commit statuses (read); Codespaces and Codespaces lifecycle admin (read and write) for Phase 2; Email addresses (read).
- **MCP hosts authenticate with OAuth 2.1** against the same Better Auth server: dynamic client registration, the MCP URL as the OAuth `resource`, and signed JWT access tokens that the Worker verifies against its own keys.
- All GitHub tokens stay on the Worker/DO host and are never injected into `just-bash` `env`.

---

## 4. MCP tool surface and Edge VFS runtime

DevSpace keeps the remote MCP surface fixed at 7 tools (`https://mcp.devspace.run/mcp`), independent of which compute mode is enabled:

| Tool | Inputs | Runs on | Role |
| :--- | :--- | :--- | :--- |
| **`list_repos`** | `limit?` | Worker + GitHub API | Lists accessible GitHub repos for `open_workspace`. |
| **`open_workspace`** | `repo`, `ref?`, `branch?`, `workspace_id?`, `task?` | Worker + `WorkspaceDO` | Hydrates a fresh per-task VFS (`depth: 1` clone, or Worker-side API snapshot fallback) or resumes an existing workspace. Returns `workspace_id`, top-level map, `AGENTS.md`, CI/compute state, and setup skill hint. |
| **`read`** | `workspace_id`, `path`, `offset?`, `limit?` | `WorkspaceDO`, or the Codespace while it is awake | Line-numbered file read (~20ms); also serves virtual `.devspace/skills/devspace-setup.md`. |
| **`write`** | `workspace_id`, `path`, `content` | `WorkspaceDO`, or the Codespace while it is awake | Create or overwrite a file (1 MiB ceiling). |
| **`edit`** | `workspace_id`, `path`, `edits` | `WorkspaceDO`, or the Codespace while it is awake | Exact, unique, non-overlapping multi-block text edit. |
| **`bash`** | `workspace_id`, `command` | `WorkspaceDO` / Worker / the Codespace while it is awake | On the edge: fast text tools, `git`, `gh`, and `devspace`; a command that needs a machine redirects (`ci` mode) or wakes the pooled Codespace (`codespace` mode). While the Codespace is awake the whole command runs there. |
| **`show_changes`** | `workspace_id` | `WorkspaceDO`, or the Codespace while it is awake | Computes `O(D)` unified diff against base commit from copy-on-write baselines. |

### Edge VFS invariants (already implemented)
- **Zero phantom DO allocation:** `WorkspaceDO` initializes `@cloudflare/computer` lazily and probes `sqlite_master` read-only on lookups so 404s write zero SQLite rows.
- **Copy-on-write `O(D)` baselines:** `devspace_dirty_baselines` captures pre-mutation content only on first touch (zero mirrored base-file table on open, auto-pruned when a file reverts).
- **Native grep and zero read-only writes:** `rg` delegates to `computer.fs.grep` (supporting `-g`/`--glob`, `-t`/`--type`, `--files`, `-i`, `-l`, `-F`), and read-only `bash` calls skip `devspace_meta` writes.
- **Zero GitHub polling in DOs:** Standalone `devspace verify`, `devspace verify --resume`, `devspace status`, and `gh` execute in the stateless Worker after a ~5ms DO RPC.
- **Preview-gated TTL alarms:** Idle workspace cleanup alarms (`deleteAlarm()` then `deleteAll()`) only schedule when `AUTONOMOUS_JOBS_ENABLED === "true"` (disabled in local and `preview` Wrangler envs, enabled in `production`).

---

## 5. Heavy compute: two modes, routed by DevSpace

DevSpace owns routing behind a single `ComputeBackend` Effect service in `packages/core`. The model never picks a mode or a machine lifecycle: it runs commands and gets actionable output. The user picks one setting per repo.

```text
MCP tool call (read / write / edit / bash)
  ├── Codespace awake for this (user, repo)     -> RepoRunnerDO -> devspace-runner (real fs, bash, git)
  └── Codespace stopped or not enabled          -> Edge VFS
        ├── Fast text / git / nl / rg / sed / jq  -> WorkspaceDO (just-bash, ~10ms, $0 compute)
        ├── Standalone gh / devspace status       -> Stateless Worker (Octokit / DO RPC)
        ├── Standalone devspace verify [...]      -> Mode 1: GitHub Actions CI
        └── Command that needs a machine          ->
              ├── repo.computeMode === "ci"         -> Exit 127, names `devspace verify [target|--cmd ...]`
              └── repo.computeMode === "codespace"  -> Wake Codespace, hand off, run there
```

### Mode 1: GitHub Actions CI (`mode: "ci"`, default)

On-demand, one-shot verification on the user's or team's existing GitHub Actions runners. Zero idle compute cost and clean compliance with GitHub Actions terms (strictly testing the repository's own code and exiting immediately).

1. **Dispatch and matching mechanics:**
   - Worker calls `WorkspaceDO.getVerifyPayload(orgId)` (~5ms, returns metadata + only the `D` dirty files, capped at 100 files).
   - Worker creates blobs, tree, and commit via GitHub Git Data API and force-updates ephemeral shadow branch `refs/heads/devspace-verify/<workspace_id>`. Only verify writes under `devspace-verify/`; it is never a working branch (those are `devspace/<workspace_id>`), so the force-push can never rewrite an agent's pushed work or the pull request opened from it. `open_workspace` and the workspace's `git push` refuse branch names under it.
   - If `.github/workflows/devspace-verify.yml` exists on the repo's default branch:
     - Dispatch via `workflow_dispatch` directly on `ref: "devspace-verify/<workspace_id>"` (so GitHub sets `head_branch = shadowRef` and `head_sha = commitSha`, with no `on: push` trigger to double-fire CI), passing `return_run_details: true` so the response names the created run and matching is exact.
     - Pass inputs `{ target }` and, when `--cmd "<command>"` is requested and the workflow declares a `command` input, `{ command }`.
   - If `devspace-verify.yml` does not exist yet:
     - Rely on existing `on: push` workflows matching `commitSha`, or return `status: no_ci` pointing to `devspace-setup`.
2. **Bounded wait and log output:**
   - Poll in the stateless Worker for up to 25 seconds (safe for MCP host timeouts). If still running, return `run_id` for `devspace verify --resume <run_id>`.
   - Persist every run in D1 `verify_run` (updated by `/webhooks/github` `workflow_run` events and used to enforce daily org quotas).
   - On failure, distill failed job logs to ~30 lines (2 MiB download cap).
   - When `--cmd` was passed and the run **passes**, also return the last ~30 lines of the verify step's output so the agent can inspect test summaries or reproduction stdout.
3. **Locked-down workflow policy (authored by `devspace-setup`):**
   - `on: workflow_dispatch` only (no duplicate `push` trigger on `devspace-verify/*`), with inputs `target` (default `"all"`) and optional `command` (default `""`).
   - `permissions: contents: read` and zero secrets attached to the verify job.
   - `timeout-minutes: 5` and `concurrency: { group: devspace-${{ github.ref }}, cancel-in-progress: true }`.
   - `CI: true`, command passed via `env: DEVSPACE_CMD: ${{ inputs.command }}`, executed as `bash -lc "$DEVSPACE_CMD" < /dev/null`.
4. **Shadow-branch cleanup:**
   - Delete `refs/heads/devspace-verify/<workspace_id>` unconditionally when a workspace is explicitly destroyed (`DELETE /api/workspaces/:id`) or expires in `alarm()` (best-effort; never blocks DO storage wipe). The working branch `devspace/<workspace_id>` and any pull request from it are left alone.

### Mode 2: Pooled GitHub Codespaces (`mode: "codespace"`, opt-in per repo)

Warm Linux for iterating: tests, scripts, codegen (Drizzle, Prisma, TanStack Router), debugging, and `node_modules` inspection.

#### Pooling and billing model: 1 pooled Codespace per `(user, repo)`
- **Why per-user (not shared org):** GitHub owns and bills every Codespace under one GitHub user with that user's repo permissions and `GITHUB_TOKEN`. Sharing one Codespace across teammates would break tenant isolation.
- **Why pooled per repo (not per task):**
  - Fresh per-task Codespaces pay 1 to 4 minutes of cold checkout + dependency install per task and accumulate stopped disks that burn GitHub's storage quota ($0.07/GB-month even when stopped; 15 GB-months free on GitHub Free, 20 on Pro).
  - One pooled Codespace per `(user, repo)` keeps `node_modules`, `.turbo`, Cargo target, and package caches warm on disk: warm resume takes 30 to 45 seconds (measured; about 60 to 75 seconds for a new Codespace), and compute stops billing the moment the Codespace stops (120 core-hours = 60 hrs/mo free on 2-core; $0.18/hr after).
  - A thread waits on the user about 3.5x longer than it runs; pooling lets other threads on the same repo use the box during that wait.
  - Auto-deleting stopped Codespaces after 3 to 7 days (`retention_period_minutes`) drops storage back to $0 once a user moves on from a repo.

#### Ownership: the awake side owns the files
Machine-needing calls arrive a median of 7 seconds apart (section 1, evidence), so syncing around every command would run constantly. Ownership alternates instead, with two handoffs per wake cycle:

- **Codespace running:** it is authoritative. Every tool call for the workspace (`read`, `write`, `edit`, `bash`) runs in its worktree through `devspace-runner`, on real bash and real git. No per-command sync, and no `git`/`gh` shim gaps.
- **Codespace stopped:** the Edge VFS is authoritative. It serves reads, search, planning, small edits, `gh`, and `devspace verify` at no compute cost.
- **Handoff on wake (edge -> Codespace):** `RepoRunnerDO` sends `baseSha` plus the workspace's dirty files (`O(D)`, same payload as `getVerifyPayload`). The runner creates or updates the worktree and applies them.
- **Draining:** once a stop, delete or rebuild begins, no new claim or write is accepted (the caller is told to retry) and the ones in progress finish first, so nothing that was acknowledged can land after its workspace was synced back.
- **Handoff before stop (Codespace -> edge):** the runner returns the files changed since wake (tracked and untracked, excluding ignored paths). They are applied to `WorkspaceDO` under the existing ceilings, and only then does DevSpace stop the Codespace. "Synced" is something the edge confirms: only after the edge holds everything a report carried does `RepoRunnerDO` send `handoff_ack` with that report's tree. Until then the runner never prunes the worktree or lets a `handoff_in` overwrite it.
- **Ownership marker:** `WorkspaceDO` stores `owner: "edge" | "codespace"` and `syncedAt`. If the Codespace stopped without a sync-back (GitHub's backstop timer, a crash, a sync-back over the ceilings), the workspace is marked `needs_wake`: the next tool call wakes the Codespace instead of serving stale edge files.

#### Runtime architecture (`RepoRunnerDO` + `devspace-runner`)
GitHub Codespaces has REST APIs for `create`, `list`, `start`, `stop`, and `delete`, but no REST `exec` endpoint. Execution therefore uses a lightweight outbound WebSocket daemon:

1. **`devspace-runner` (`packages/runner`):**
   - Started automatically via `postStartCommand` in `.devcontainer/devspace/devcontainer.json` (authored by `devspace-setup`, or bootstrapped with a default devcontainer config).
   - Started with `DEVSPACE_RUNNER_TOKEN=$GITHUB_TOKEN`: the token GitHub already puts in every Codespace (verified live: it answers `GET /user` for the Codespace's owner). Nothing is provisioned or stored. It also reads GitHub's built-in `CODESPACE_NAME` and `GITHUB_REPOSITORY`.
   - Dials **outbound** to `wss://mcp.devspace.run/api/runner/ws` with that token + `X-Codespace-Name`. The Worker resolves the token to a GitHub user (`GET /user`), maps it to a DevSpace user through the stored sign-in account, and uses that user's own app token to `GET /user/codespaces/{name}`, which proves ownership and names the repository (`apps/mcp/src/runner-auth.ts`). The Codespace must be DevSpace's own (its display name) and running, and the presented token must itself be able to push to that repository: a Codespace's token is scoped to its own repository, so another of the user's Codespaces (say one running untrusted code on a public fork) cannot pose as this one's runner. `RepoRunnerDO` accepts only the Codespace it created or adopted, by name, and never while it is stopping or has stopped it.
   - Kept alive by a supervisor that restarts it only after a crash. An intentional exit (DevSpace's `shutdown`, its own idle exit, a signal) is final; the next start of the Codespace starts it again.
   - Maintains isolated per-workspace Git worktrees inside the single Codespace (`.devspace/worktrees/<workspace_id>`, max 10, LRU pruned after sync-back) sharing the global pnpm/cargo/uv store. Real sessions reached 8 concurrent worktrees on one repo.
   - Serves file operations (`read`, `write`, `edit`, `list`, `grep`) and `exec` against the workspace's worktree, with `CI=true` and process-group kill on timeout or cancel.
2. **`RepoRunnerDO` (`apps/mcp/src/repo-runner-do.ts`):**
   - Keyed by `${userId}:${repoFullName lowercased}` (strictly 1 DO and at most 1 Codespace per `(user, repo)`). A Codespace belongs to a GitHub user and repository, not to an organization; tenant checks stay in `WorkspaceDO`.
   - Uses Cloudflare's **WebSocket Hibernation API** (`this.ctx.acceptWebSocket(server)` + `ws.serializeAttachment(...)`) so an idle connected Codespace incurs **$0 DO duration**.
   - Exposes typed RPC methods: `ensureStarted(input)`, `getRunnerStatus()`, `handoffIn(input)`, `fileOp(input)`, `exec(input)`, `pollExec(input)`, `cancelExec(input)`, `handoffOut(input)`, `stopNow()`, `rebuild()`, `destroyCodespace()`.
   - Enforces a single-flight `startingPromise` lock so concurrent calls never create duplicate Codespaces, and checks `GET /repos/{owner}/{repo}/codespaces` before creating a new one.
   - Returns `{ status: "running", execId }` when cold start + command exceeds the ~20-second MCP wait window, so the agent resumes with `devspace exec --resume <execId>`.
3. **Budgets (sized from observed usage):**
   - Command hard limit: 10 minutes, resumable through `execId`. 3.3% of real machine commands ran past 120 seconds, so a 120-second kill would break ordinary builds and test runs.
   - Daily machine-hours cap per repo, set by the user (default 8 hours). This is the spend guard; an exec count is not, because 34% of real session-hours exceeded 50 machine commands.
   - Abuse backstop: 600 execs/hour per user (observed peak 532).
4. **Idle shutdown (DevSpace stops the box, GitHub is the backstop):**
   - `RepoRunnerDO` schedules a single bounded `alarm()` (gated behind `AUTONOMOUS_JOBS_ENABLED === "true"`) for `lastActivityAt + idleTimeoutMs` (default 5 minutes). When it fires it runs `handoffOut` for every owned workspace, then calls `POST /user/codespaces/{name}/stop`, closes the WebSocket, updates D1 state to `stopped`, and does not reschedule. A stop GitHub does not confirm is retried by the alarm 1 minute later, 3 attempts in all; after that DevSpace stops trying and GitHub's own idle timer stops the Codespace. Any accepted runner connection leaves an idle deadline armed.
   - The Codespace is created with `idle_timeout_minutes: 15` so GitHub's own timer only fires if DevSpace's stop failed, and `retention_period_minutes: 10080` (7 days, configurable 1 to 14 days).
   - 59% of the user's follow-up prompts arrive within 5 minutes of the agent finishing, so a 5-minute idle stop keeps the box warm through normal back-and-forth.

#### User visibility and controls (`apps/web`)
Users never configure worktree pooling or WebSocket plumbing. Because Codespaces spend the user's own GitHub quota, `apps/web` makes compute state and billing controls explicit on the **Repositories** view:

- **Per-repo compute mode toggle:** `GitHub Actions CI` (default) vs `GitHub Codespaces`.
- **Warm Codespace card (when `codespace` mode is enabled):**
  - Live status: `Not created`, `Stopped (warm disk)`, `Starting...`, or `Running (auto-stops in Xm)`.
  - Machine & policy summary: e.g. `2-core ($0.18/hr) · 5m idle stop · 7d auto-delete · 8h/day cap`, plus hours used today and a direct link to the Codespace on GitHub.
  - Clear outcome buttons: **`Warm up` / `Start`**, **`Stop`** (cuts compute to $0 immediately, keeps warm disk), **`Rebuild`** (deletes and recreates clean if deps or disk drift), and **`Delete`** (cuts storage to $0 immediately).
  - Tucked-away repo settings: machine size (`basicLinux32gb` 2-core default vs 4-core/8-core), idle auto-stop minutes (default `5`), stopped retention days (default `7`), and daily hours cap (default `8`).

#### Who decides what
- **The user decides policy:** whether a repo may use a Codespace, and its caps. Enabling it bills their GitHub account and needs an extra scope, so it is never an MCP tool. An agent that hits a wall in `ci` mode gets an error naming what is missing and a link the user can open to enable Codespace mode.
- **DevSpace decides routing:** inside what the user allowed, waking and stopping are automatic and need no per-wake approval.
- **The agent decides nothing about modes** through PR 10. PR 11 experiments with telling it what the workspace can do (section 7).

---

## 6. Durable Objects cost-safety contract

Both `WorkspaceDO` and `RepoRunnerDO` follow the repo's DO cost-safety invariants:

- **Finite bounds per external trigger:**
  - `WorkspaceDO`: max 1,200 files / 25 MiB API hydration, 64 MiB SQLite DB ceiling, 1 MiB max file size, 200 dirty files, 100 files pushed per verify, zero full-tree scans on `rg`/`diff`/`status`, zero GitHub polling inside the DO.
  - `RepoRunnerDO`: max 1 Codespace per `(user, repo)`, max 1 active WebSocket per runner, 10-minute command limit, 20 MiB per handoff in either direction, user-set daily machine-hours cap per repo, 600 execs/hour abuse backstop.
- **Zero-cost idle state:** `WorkspaceDO` stays asleep between requests; `RepoRunnerDO` uses WebSocket Hibernation (`acceptWebSocket`) while connected and stops the Codespace via alarm after 5 minutes idle.
- **No speculative or perpetual alarms:** Alarms exist only for concrete idle deadlines (`expiresAt` or `idleStopAt`), terminate without rescheduling once expired/stopped, and are disabled by default outside production (`AUTONOMOUS_JOBS_ENABLED !== "true"`).
- **Runtime kill switches:** `DEVSPACE_KILL_SWITCH`, `DEVSPACE_VERIFY_ENABLED`, and `CODESPACES_ENABLED` stop runaway work without a redeploy.
- **Amplification observability:** Every open, diff, verify, runner start, handoff, exec, and alarm emits structured JSON telemetry (`operationId`, `objectId`, `organizationId`, `origin`, `rowsRead`, `databaseSize`, `elapsedMs`, `terminalReason`).

---

## 7. Implementation plan: QA tooling, 10 stacked PRs, and 1 experiment

The stack sits on `feat/v2`. Before it starts, the uncommitted cost-safety refactor in the working tree lands as its own commit (`apps/mcp/.dev.vars` stays untracked).

| # | PR | Phase | Rough size |
| :--- | :--- | :--- | :--- |
| 0 | `chore: QA tooling` | 0 | ~600 lines |
| 1 | `fix: edge shell correctness` | 1 | ~250 lines |
| 2 | `feat: routing telemetry` | 1 | ~200 |
| 3 | `feat(ci): harden verify` | 1 | ~600 |
| 4 | `feat: repo compute settings` | 1 | ~500 |
| 5 | `feat(web): dashboard catch-up and compute mode toggle` | 1 | ~450 |
| 6 | `feat(github): codespaces client` | 2 | ~600 |
| 7 | `feat(runner): devspace-runner` | 2 | ~900 |
| 8 | `feat(mcp): RepoRunnerDO` | 2 | ~800 |
| 9 | `feat(mcp): routing and ownership handoff` | 2 | ~700 |
| 10 | `feat(web): codespace card` | 2 | ~400 |
| 11 | `experiment: agent-facing contract` (draft) | 3 | ~250 |

Through PR 10 the agent sees the same 7 tools and DevSpace routes everything itself.

### Phase 0: QA tooling (PR 0)

Without this, every later PR is verified by ad hoc scripts. Modelled on the GitCMS repo's `gitcms-qa` setup:

- A `devspace-qa` skill stating the invariants: test inside the feature worktree, use the exact local origin, use synthetic sessions, and only mutate the fixture repository.
- `pnpm dev:seed`: gives a worktree its own local Cloudflare state copied from the primary checkout, its own `.dev.vars` with local URLs, and a unique QA bootstrap secret.
- `pnpm qa:browser`: a synthetic signed-in session for `agent-browser`, through a bootstrap endpoint that only answers local requests carrying the QA secret.
- `pnpm qa:mcp`: a scripted MCP client that runs the OAuth flow and calls tools, standing in for a real host.
- A fixture-repository allowlist (`DEVSPACE_QA_REPOSITORY=Waishnav/devspace-test-env`) so QA never pushes to a real repository.
- A check that the QA bootstrap cannot ship in a production build.

### Phase 1: CI mode and the dashboard (PRs 1 to 5)

1. **`fix: edge shell correctness`**
   - Custom `rg` in [workspace-do.ts](/home/waishnav/personal/devspace/apps/mcp/src/workspace-do.ts) drops unknown flags but keeps their values as positionals, so `rg -C 3 foo src` searches for "3". Implement `-A/-B/-C/-o/-v/-c/-w/-e/-m` or reject them with exit 2; never guess.
   - Unsupported `git` and `gh` forms fail loudly and name the working alternative (for example `git show ref:path` -> `gh api` contents, or the `read` tool).
   - Remove the unused classic `repo`/`workflow` scope request from `packages/auth`.
   - Restrict CORS to `APP_URL` instead of reflecting any origin with credentials.
   - `open_workspace` refuses a repository the app is not installed on, naming the install link, instead of cloning a public repository it cannot push to.
2. **`feat: routing telemetry`**
   - Extend [telemetry.ts](/home/waishnav/personal/devspace/apps/mcp/src/telemetry.ts) with: redirect hits by binary, unsupported `git`/`gh` hits by subcommand, verify runs per workspace, and whether a workspace ended in a PR.
   - Per workspace, record the three baseline metrics from section 1: cheap calls before the first machine command, share of active time before it, and machine-on share of active time.
3. **`feat(ci): harden verify`**
   - Fix `verifyShadowRef` in [client.ts](/home/waishnav/personal/devspace/packages/github/src/client.ts): dispatch `workflow_dispatch` on `ref: input.shadowRef`, forward `inputs.command` when provided, and match the dispatched run accurately.
   - `devspace verify --cmd "<command>"` in [worker-commands.ts](/home/waishnav/personal/devspace/apps/mcp/src/worker-commands.ts), gated on `setupState.supportsVerifyCommand` and the repo's `allowVerifyCommand`; `fetchStepOutputOnPass` returns the last ~30 lines when a `--cmd` run passes.
   - `deleteShadowRef` on workspace destroy and expiry (best-effort).
   - Locked-down workflow template in [devspace-setup.ts](/home/waishnav/personal/devspace/packages/core/src/skills/devspace-setup.ts); `RepoSetupState` gains `supportsVerifyCommand` and `hasDevspaceDevcontainer`.
4. **`feat: repo compute settings`**
   - Migration `0002_compute_modes.sql` extending `repo`: `compute_mode` (`'ci' | 'codespace'`, default `'ci'`), `allow_verify_command`, `supports_verify_command`, `codespace_machine`, `codespace_idle_minutes`, `codespace_retention_days`, `codespace_daily_hours_cap`.
   - `repo_runner` table for status on list views without waking DOs: `id`, `organization_id`, `user_id`, `repo_full_name`, `codespace_name`, `machine`, `state`, `github_url`, `last_active_at`, `seconds_used_today`, `created_at`, `updated_at`.
   - Better Auth 1.7.5 Drizzle schema drift in its own migration.
   - `ComputeMode`, `RepoComputeConfig`, and the `ComputeBackend` service tag in `packages/core/src/compute.ts`.
   - `GET /api/repos` merges persisted `repo` rows and real workflow flags (today `listRepos` hardcodes `hasDevspaceWorkflow: false`); `PATCH /api/repos/:owner/:name/settings` with owner/admin RBAC; `GET /api/workspaces/:id/verify-runs`.
5. **`feat(web): dashboard catch-up and compute mode toggle`**
   - Catch-up on what the dashboard shows wrongly or not at all today: the repo CI badge reads real data, a delete-workspace action (the API exists, the UI does not), and verify-run history on the workspace page.
   - `DiffViewer` moves from hardcoded `zinc-*` colors to theme tokens.
   - Per-repo compute mode toggle on [repos.tsx](/home/waishnav/personal/devspace/apps/web/src/routes/repos.tsx), with `GitHub Codespaces` marked as coming until PR 10.

**Phase 1 gate:** unit tests for `--cmd` parsing, dispatch ref/matching, pass-log tail, and `RepoSetupState` detection; `workerd` tests for settings persistence, RBAC, and shadow-ref cleanup; a live `devspace verify typecheck` and `devspace verify --cmd "pnpm --filter @devspace/core test"` on `Waishnav/devspace`; before/after screenshots for PR 5.

### Phase 2: Codespace mode (PRs 6 to 10)

6. **`feat(github): codespaces client`**
   - `packages/github/src/codespaces.ts` wrapped in Effect: `listRepoCodespaces`, `createRepoCodespace`, `startCodespace`, `stopCodespace`, `deleteCodespace`, `getCodespace`, and `setUserCodespaceSecret` (GitHub public-key sealed box, Workers-compatible).
   - No re-authorization flow: the GitHub App already carries the Codespaces permissions. First confirm that an app user token can create and manage Codespaces. A per-user `runnerToken` hash in D1.
7. **`feat(runner): devspace-runner`**
   - Zero-native-dependency Node 22+ CLI in `packages/runner`.
   - Typed frames: `hello`, `handoff_in`, `file_op`, `exec_request`, `exec_output`, `exec_result`, `handoff_out`, `cancel`, `shutdown`, `ping/pong`.
   - Worktree management, file operations, exec with process-group kill, and change capture for `handoff_out`.
   - `devspace-setup` optionally generates `.devcontainer/devspace/devcontainer.json`.
8. **`feat(mcp): RepoRunnerDO`**
   - WebSocket Hibernation, single-flight `ensureStarted()`, idle `alarm()` that syncs back then stops, `CODESPACES_ENABLED` kill switch, daily-hours accounting, typed RPCs.
9. **`feat(mcp): routing and ownership handoff`**
   - The stateless Worker routes each tool call by the workspace's `owner` marker (never DO-to-DO loops).
   - `handoffIn` on wake, `handoffOut` before stop, `needs_wake` recovery, and the daily cap.
   - REST for the dashboard: `GET /api/repos/:owner/:name/codespace`, `POST .../start`, `POST .../stop`, `POST .../rebuild`, `DELETE .../codespace`.
10. **`feat(web): codespace card`**
    - The Warm Codespace card and settings described in section 5.

**Phase 2 gate:** `workerd` tests for `RepoRunnerDO` proving hibernation recovers across `evictDurableObject`, single-flight start never creates two Codespaces, the idle alarm syncs back, stops, and never reschedules, `AUTONOMOUS_JOBS_ENABLED="false"` suppresses alarms, `CODESPACES_ENABLED="false"` blocks creation, and the daily cap blocks a wake. Property tests for ownership: after any interleaving of edge edits, wake, Codespace edits, and stop, the edge and the worktree agree on every file under the ceilings, and a missed sync-back always yields `needs_wake`. Unit tests for the runner's change capture and process-group kill. A live run on `Waishnav/devspace`: edit on the edge, run `pnpm --filter @devspace/core test`, confirm it ran in the Codespace, wait for auto-stop, read the edited file from the edge.

### Phase 3: agent-facing contract (PR 11, draft, experimental)

The bet: agents adapt to an environment when the MCP tells them what it is. PR 11 tests that without changing who decides policy.

- `open_workspace` returns what the workspace can do: where "run a command" lands and where `devspace verify` lands, per the table below.
- MCP `instructions`: read and plan first, batch edits, and the first machine command wakes a box that bills the user and takes about 30 to 45 seconds (60 to 75 for a new one).
- Two verbs with different meanings: running a command is iterating; `devspace verify` is the clean-room check before a PR.

| Repo has | Run a command | `devspace verify` |
| :--- | :--- | :--- |
| Codespace enabled + CI workflow | Codespace | CI |
| CI workflow only | Redirects to `devspace verify` | CI |
| Codespace only | Codespace | Runs in the Codespace |
| Neither | Explains, points to the setup skill | Same |

No strict phases: a rule that planning cannot wake the machine would break debugging, where investigating means running a repro.

**How it is judged:** PR 2's telemetry against the unconstrained baseline in section 1. If agents adapt, cheap calls and active time before the first machine command rise, and machine-on share falls.

**The switch:** `DEVSPACE_AGENT_CONTRACT` (default `"false"`). Off, every MCP response is byte-for-byte what it was before PR 11 (a golden transcript recorded on the commit before it guards this). On, the server sends the instructions, `open_workspace` replaces its one-line environment note with the capability block, and a call that hits a wall gets one more text part naming what is missing and the user's link. The block is derived from the routing decision itself (`decideRoute`), so it cannot promise a route DevSpace would not take. Every `tool.call` event carries `arm: "contract" | "baseline"`, and `pnpm telemetry:report` summarizes each arm separately.

**Where the table bends to what routing does today:** with a Codespace and no CI workflow, `devspace verify` does not run in the Codespace (verify always targets CI), so the block says there is no CI check and to run the tests as a command before the PR.

---

## 8. Not in this stack

- **A running app inside the Codespace:** a long-lived dev server, a browser tool that returns screenshots as images, a forwarded URL for the user, and per-repo dev secrets. Sessions that used a browser hold 94% of the measured active hours, so this is the next stack once PR 11's numbers are in.
- `@pierre/diffs` interactive MCP ext-apps review cards (`packages/ui`) and host-specific tool-surface quirks from v1.
- `gh stack` stacked PR workflows, and git history beyond the depth-1 clone on the edge.
- Optional "Dedicated per-task Codespace" override for conflicting multi-service parallel runs.
