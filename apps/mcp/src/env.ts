import type { RepoRunnerDO } from "./repo-runner-do.ts";
import type { WorkspaceDO } from "./workspace-do.ts";

export interface WorkerEnv {
  readonly DB: D1Database;
  readonly WORKSPACE_DO: DurableObjectNamespace<WorkspaceDO>;
  readonly REPO_RUNNER_DO: DurableObjectNamespace<RepoRunnerDO>;
  readonly APP_URL: string;
  readonly MCP_PUBLIC_URL: string;
  /**
   * The public WebSocket URL a Codespace's runner dials (default: derived from MCP_PUBLIC_URL).
   * Local development keeps the Worker's own URLs on loopback and points only this at a tunnel.
   */
  readonly RUNNER_WS_URL?: string;
  readonly BETTER_AUTH_SECRET: string;
  readonly GITHUB_CLIENT_ID: string;
  readonly GITHUB_CLIENT_SECRET: string;
  readonly GITHUB_APP_ID?: string;
  readonly GITHUB_APP_SLUG?: string;
  readonly GITHUB_APP_PRIVATE_KEY?: string;
  readonly DEVSPACE_DEV_TOKEN?: string;
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_WEBHOOK_SECRET?: string;
  readonly AUTONOMOUS_JOBS_ENABLED?: string;
  readonly DEVSPACE_KILL_SWITCH?: string;
  readonly DEVSPACE_VERIFY_ENABLED?: string;
  /** Kill switch for Codespace mode: anything but "true" refuses to create, start or connect a Codespace. */
  readonly CODESPACES_ENABLED?: string;
  /** The agent-facing contract experiment (src/agent-contract.ts): "true" tells the agent what its workspace can do. Default off. */
  readonly DEVSPACE_AGENT_CONTRACT?: string;
  readonly WORKSPACE_IDLE_TTL_MS?: string;
  readonly MAX_WORKSPACES_PER_ORG?: string;
  readonly MAX_VERIFY_RUNS_PER_ORG_PER_DAY?: string;
  /** Local QA only (see .agents/skills/devspace-qa); never set in production. */
  readonly DEVSPACE_QA_BOOTSTRAP_SECRET?: string;
  /** The one repository QA may mutate, as owner/name. */
  readonly DEVSPACE_QA_REPOSITORY?: string;
}

declare global {
  /** Build-time constant from wrangler.jsonc `define`; false in the production environment. */
  const __DEVSPACE_QA_BOOTSTRAP__: boolean | undefined;
}
