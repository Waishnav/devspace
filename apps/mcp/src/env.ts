import type { WorkspaceDO } from "./workspace-do.ts";

export interface WorkerEnv {
  readonly DB: D1Database;
  readonly WORKSPACE_DO: DurableObjectNamespace<WorkspaceDO>;
  readonly APP_URL: string;
  readonly MCP_PUBLIC_URL: string;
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
  readonly WORKSPACE_IDLE_TTL_MS?: string;
  readonly MAX_WORKSPACES_PER_ORG?: string;
  readonly MAX_VERIFY_RUNS_PER_ORG_PER_DAY?: string;
}
