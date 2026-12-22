import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations(new URL("../../packages/db/migrations", import.meta.url).pathname);

// Codespace mode's laws need flag combinations, and flags are bindings fixed per runtime,
// so each combination is its own project. Everything else runs in the default project.
const CODESPACES_DISABLED = ["test/codespaces-disabled.test.ts"];

// The agent-facing contract experiment switched on (DEVSPACE_AGENT_CONTRACT=true).
const AGENT_CONTRACT_ON = ["test/agent-contract-on.test.ts"];

const CODESPACES_ON = [
  "test/repo-runner-do.test.ts",
  "test/runner-auth.test.ts",
  "test/ownership-model.test.ts",
  "test/repo-runner-lifecycle.test.ts",
  "test/drain-model.test.ts",
  "test/codespace-access.test.ts",
];

function project(name: string, files: { include: string[]; exclude?: string[] }, flags: { autonomousJobs: boolean; codespaces: boolean; agentContract?: boolean }) {
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // A second, empty database lets the migration test replay migrations from scratch.
          d1Databases: ["MIGRATION_DB"],
          bindings: {
            // Pinned so a worktree's seeded .dev.vars (pnpm dev:seed) cannot change response text.
            APP_URL: "http://localhost:7678",
            MCP_PUBLIC_URL: "http://localhost:7677",
            BETTER_AUTH_SECRET: "test-secret-key-for-vitest-32chars!",
            GITHUB_CLIENT_ID: "test-gh-client-id",
            GITHUB_CLIENT_SECRET: "test-gh-client-secret",
            DEVSPACE_DEV_TOKEN: "dev-test-token-123",
            // The dev principal's GitHub token; tests that reach GitHub substitute it (test/github-stub.ts).
            GITHUB_TOKEN: "ghu_test_token",
            AUTONOMOUS_JOBS_ENABLED: String(flags.autonomousJobs),
            CODESPACES_ENABLED: String(flags.codespaces),
            DEVSPACE_KILL_SWITCH: "false",
            DEVSPACE_AGENT_CONTRACT: String(flags.agentContract ?? false),
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      name,
      include: files.include,
      exclude: files.exclude ?? [],
      globalSetup: ["./test/rg-oracle.global-setup.ts"],
      // The rg oracle test replays hundreds of invocations through one DO.
      testTimeout: 120_000,
    },
  };
}

export default defineConfig({
  test: {
    projects: [
      // Preview-like defaults: no autonomous work.
      project("default", { include: ["test/**/*.test.ts"], exclude: [...CODESPACES_DISABLED, ...CODESPACES_ON, ...AGENT_CONTRACT_ON] }, { autonomousJobs: false, codespaces: true }),
      project("codespaces-disabled", { include: CODESPACES_DISABLED }, { autonomousJobs: true, codespaces: false }),
      // Production-like: alarms and Codespaces on.
      project("codespaces", { include: CODESPACES_ON }, { autonomousJobs: true, codespaces: true }),
      project("agent-contract", { include: AGENT_CONTRACT_ON }, { autonomousJobs: false, codespaces: true, agentContract: true }),
    ],
  },
});
