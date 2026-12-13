# DevSpace v2 Architecture & Build Plan

## 1. Thesis & Product Positioning

The remote dev environment and cloud coding-agent market (always-on sandboxes, proprietary cloud IDEs, bundled LLM subscriptions) is saturated and high-COGS. DevSpace v2 takes the opposite bet:

- **No proprietary agent loop or AI subscription:** Users connect the general-purpose AI they already pay for (**ChatGPT, Gemini, Claude, Grok Bot**) to DevSpace over remote **MCP**.
- **No always-on containers:** Cheap inner-loop work (hydrating repos, reading, grepping, editing, diffing, `git`, `gh`) runs in an always-on **Edge Virtual Filesystem** (Cloudflare Durable Objects + SQLite via `@cloudflare/computer` / `@cloudflare/dofs` + `just-bash` Dynamic Worker isolates) at sub-100ms latency and near-zero idle cost.
- **BYO Heavy Compute via GitHub CI:** Heavy verification (typecheck, lint, tests, build) runs on the user's or team's existing **GitHub Actions** compute rather than duplicating CI locally or renting cloud VMs.
- **Built for the "first-shot right" trajectory:** Frontier models are rapidly reducing first-attempt static-check mistakes. DevSpace v2 optimizes unapologetically for a clean, batched **VFS → CI → PR** loop instead of over-engineering around multi-round local container thrashing.
- **Target ICP:** Individuals and engineering teams (not heavyweight enterprise SAML/SCIM).

---

## 2. Monorepo & Technical Stack

Promote `~/personal/devspace` from a single-package Node CLI (`v1.1.1`) to a lean **pnpm + Turborepo** monorepo modeled on `gitcms` (kept to ~6 packages so typecheck and test loops stay fast):

```text
apps/
  web/              # TanStack Start + Better Auth + Cloudflare Vite plugin
                    # (GitHub sign-in, orgs/teams, repo settings, live diff viewer, usage)
  mcp/              # Cloudflare Worker + Durable Objects (@cloudflare/computer VFS,
                    # just-bash isolate, remote MCP server + OAuth 2.1 provider)
  cli/              # Existing v1.1.1 local daemon moved intact (untouched, optional local backend)
packages/
  core/             # Effect 4 service contracts (WorkspaceBackend, VerificationBackend),
                    # apply-patch semantics, and MCP host tool-surface quirks (from v1)
  auth/             # Better Auth + organization plugin + @better-auth/oauth-provider + RBAC
  github/           # Effect-wrapped Octokit layer: VFS hydration, host-side git/gh RPCs,
                    # shadow-ref push, Actions dispatch/polling, CI Log Distiller
  ui/               # Shared @pierre/diffs review cards & MCP ext-app UI (extracted from v1)
```

### Key Technical Decisions
- **Effect 4 in all new v2 packages:** Adopt `effect` (`4.x`) across `apps/web`, `apps/mcp`, `packages/core`, `packages/github`, and `packages/auth` for `Layer` dependency injection, `Schedule` retries, `Fiber` timeouts/cancellation, and typed errors. Drop `better-result` in new code; do **not** migrate the 23 legacy files in `apps/cli`.
- **Reuse selectively from v1.1.1:** Extract `src/tool-surfaces/*` (ChatGPT/Claude/Codex/Gemini MCP quirks), `src/apply-patch.ts`, and `src/ui/review-diff.tsx` (`@pierre/diffs` cards). Leave the local Express daemon + subagent adapters in `apps/cli`.
- **Linting & DB:** `oxlint` + Drizzle ORM (D1 for control-plane metadata; DO SQLite via `@cloudflare/dofs` for per-task VFS state).

---

## 3. Individual & Team Multi-Tenancy Model

Use **Better Auth `organization()`** + **`@better-auth/oauth-provider`** from Day 1 so individuals and teams share one schema with zero migration later.

### Data & Ownership Model
- **Personal Org by default:** Every user automatically gets a Personal Org on first GitHub login (no onboarding modal blocking solo users). Teams create a shared Org and invite members.
- **Org-scoped resources:** `github_installations`, `repos`, `workspaces`, `verify_runs`, and billing all carry `organizationId`.
- **3-Role RBAC (`packages/auth`):**
  - `owner` / `admin`: install/remove GitHub App, enable/disable repos, manage seats/billing, set repo guardrails.
  - `member`: open workspaces, edit in VFS, run `devspace verify`, and open PRs on repos they have GitHub access to.
- **Per-Task Durable Object VFS (Cloud Git Worktrees):** Each task/branch gets its own isolated Durable Object keyed by `(organizationId, repoId, workspaceId)`. Multiple teammates (or multiple chat hosts) can work on the same repo concurrently without clobbering each other, while each workspace persists across turns/days until the PR merges or expires after 7–14 days idle.

### GitHub Auth Split (Critical for Teams)
| Concern | Credential | Reason |
| :--- | :--- | :--- |
| Repo discovery & Actions webhooks (`check_run`, `workflow_run`) | **Org's GitHub App installation** | Team admin installs the GitHub App once per GitHub org; teammates don't repeat setup. |
| `git push`, `devspace verify`, `gh pr create` | **Member's GitHub App user-to-server token (`ghu_*`)** | Enforces GitHub's real per-user repo permissions, preserves real human commit/PR authorship, and respects CODEOWNERS & branch protection. |

All GitHub tokens stay strictly on the Durable Object host and are **never** injected into the `just-bash` isolate environment.

---

## 4. MCP Tool Surface (5 Tools)

Keep the remote MCP surface minimal and native to general-purpose hosts (`https://mcp.devspace.run/mcp`):

| Tool | Inputs | Runs On | Role |
| :--- | :--- | :--- | :--- |
| **`open_workspace`** | `repo` (`"owner/repo"`), `ref?`, `workspace_id?`, `task?` | Edge DO VFS | Hydrates a fresh per-task VFS from `ref` (~1.5s) or resumes an existing one. Returns `workspace_id`, repo map, loaded `AGENTS.md`, CI status, and environment guidance. |
| **`read`** | `workspace_id`, `path`, `offset?`, `limit?` | Edge DO VFS | Instant file read (~20ms). |
| **`edit` / `write`** | `workspace_id`, `path`, `edits` / `content` | Edge DO VFS | Exact-match multi-block edit / write (~20ms). |
| **`bash`** | `workspace_id`, `command` | Dynamic Worker (`just-bash`) | Executes Unix text tools, `git`, `gh`, and `devspace` against the DO VFS. |
| **`show_changes`** | `workspace_id` | Edge DO VFS | Renders the `@pierre/diffs` review card against the base commit. |

---

## 5. Edge VFS CLI Spec (Inside `just-bash`)

Grounded in actual coding-agent shell trace distributions:

1. **Native Unix Text & Script Tools (Zero Container):**
   - Core `just-bash` utilities plus explicit support for **`rg`**, **`nl`**, `grep`, `sed`, `head`, `tail`, `cat`, `ls`, `cut`, `wc`, `sort`.
   - Lightweight **`node`** / JS script execution via `@cloudflare/computer` **Codemode** so multi-file text transforms don't need a container or Python binary.
2. **`git` (over `@cloudflare/computer` `isomorphic-git`):**
   - `status`, `diff`, `log`, `grep`, `show`, `checkout`, `switch`, `branch`, `add`, `commit`, `restore`, `fetch`, `push`, `rev-parse`, `merge-base`.
   - **Important:** Because VFS hydration is shallow/fast, proxy `git show <older-ref>` and deep `git log` / `merge-base` lookups to the GitHub API when objects aren't present locally.
3. **`gh` (Host-RPC Octokit Shim — Scoped to High-Frequency Commands):**
   - **PRs:** `gh pr view`, `gh pr list`, `gh pr checks`, `gh pr comment`, `gh pr create`, `gh pr edit`, `gh pr merge`, `gh pr diff`
   - **CI / Actions:** `gh run view [--log-failed]` *(piped through CI Log Distiller)*, `gh run list`, `gh run watch` *(20s bounded)*, `gh workflow run`
   - **Repo / Issues / Read API:** `gh repo view`, `gh issue list`, `gh issue view`, `gh search code`, `gh api` (read-only by default)
4. **`devspace` (Compute & Verification Orchestrator):**
   - **`devspace verify [target] [--wait 20]` / `devspace verify --resume <run_id>`:** Snapshots dirty VFS changes onto ephemeral shadow ref `devspace/<workspace_id>` (keeping the user's real branch clean), dispatches the repo's fast CI workflow (or triggers existing push CI), waits up to 20s (safe for ChatGPT/Gemini tool timeouts), and returns either a **~30-line distilled pass/fail error summary** or `status: running (run_id)`.
   - **`devspace status`:** Prints repo, base ref, dirty file count, CI setup state, and available verify targets.
5. **Heavy-Binary Redirector Shims (`pnpm`, `npm`, `bun`, `yarn`, `npx`, `tsc`, `vitest`, `playwright`, `cargo`, `pytest`, `python3`):**
   - Return exit code `127` with a single-line actionable redirect instead of a raw `command not found` (preventing multi-turn `PATH` probing):
     ```text
     Edge VFS has no local node_modules or native runtime.
     Verify in CI with: devspace verify [target]
     For multi-file edits, use the edit tool or node.
     ```

---

## 6. Agent-Authored Repo Onboarding (`devspace-setup` Skill)

DevSpace does **not** use brittle static YAML generators to guess a repo's build/test commands.

- When `open_workspace` opens a repo that doesn't yet have a fast DevSpace verification workflow or repo guidance, DevSpace automatically surfaces a built-in **`devspace-setup` skill**.
- The user simply asks their agent to set up the repo for DevSpace. The agent inspects the repo's real package manager, caching, monorepo layout, and existing CI, then opens a PR that:
  1. Adds a fast, cached `.github/workflows/devspace-verify.yml` (`on: workflow_dispatch` with `ref` + `target` inputs) that runs targeted static checks/tests quickly on CI.
  2. Updates or adds `AGENTS.md` guidance instructing future agents to batch edits in the VFS and verify via `devspace verify` on CI.
- Once one teammate merges that PR, every member of the org immediately benefits.

---

## 7. v2-Alpha Build Milestones

1. **Milestone 1 — Monorepo & Auth Spine:**
   - Convert `~/personal/devspace` to pnpm + Turborepo; move v1.1.1 cleanly into `apps/cli`.
   - Stand up `packages/auth` (Better Auth + `organization` + `@better-auth/oauth-provider` + Personal Org hook) and `apps/web` (TanStack Start on Cloudflare Workers + GitHub App installation flow).
2. **Milestone 2 — Edge VFS + Remote MCP (`apps/mcp` + `packages/core`):**
   - Implement Durable Object workspace backed by `@cloudflare/computer` (`@cloudflare/dofs` + `just-bash` + `isomorphic-git`).
   - Expose the 5 MCP tools (`open_workspace`, `read`, `edit`/`write`, `bash`, `show_changes`) with `rg`/`nl`/`node`, virtual `git`, and heavy-binary redirect shims.
3. **Milestone 3 — GitHub CI Verification Loop (`packages/github`):**
   - Implement host-RPC `gh` CLI (11 core subcommands) + `devspace verify` (shadow-ref push, workflow dispatch / push-CI fallback, 20s bounded polling, GitHub Actions webhooks).
   - Build the **CI Log Distiller** (extracts failing step + exact compiler/linter/test errors in ~30 lines).
   - Ship the built-in **`devspace-setup` skill**.
4. **Milestone 4 — Review UI & Team Polish (`packages/ui` + `apps/web`):**
   - Wire `@pierre/diffs` review cards into `show_changes` (MCP ext-apps) and the `apps/web` org workspace dashboard.
   - Dogfood end-to-end from ChatGPT, Gemini, and Grok Bot on `devspace` and `gitcms`.

### Explicitly Deferred to v2.1+ (Not in v2-Alpha)
- **Lazy GitHub Codespaces Backend (`devspace cs exec`):** Outbound WebSocket `devspace-runner` + 1 pooled Codespace per repo + 5-min idle auto-stop (plugs cleanly into `packages/core` Effect `Layer`s once VFS + CI is validated).
- **`gh stack` support** for stacked PRs.
- **Remote browser / `agent-browser` runner** for interactive UI screenshot verification.
