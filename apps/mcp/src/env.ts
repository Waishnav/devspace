export interface WorkerEnv {
  readonly DB: D1Database;
  readonly WORKSPACE_DO: DurableObjectNamespace;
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
}
