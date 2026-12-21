import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations(new URL("../../packages/db/migrations", import.meta.url).pathname);

export default defineConfig({
  test: {
    globalSetup: ["./test/rg-oracle.global-setup.ts"],
    // The rg oracle test replays hundreds of invocations through one DO.
    testTimeout: 120_000,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // A second, empty database lets the migration test replay migrations from scratch.
        d1Databases: ["MIGRATION_DB"],
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-key-for-vitest-32chars!",
          GITHUB_CLIENT_ID: "test-gh-client-id",
          GITHUB_CLIENT_SECRET: "test-gh-client-secret",
          DEVSPACE_DEV_TOKEN: "dev-test-token-123",
          // The dev principal's GitHub token; tests that reach GitHub substitute it (test/github-stub.ts).
          GITHUB_TOKEN: "ghu_test_token",
          AUTONOMOUS_JOBS_ENABLED: "false",
          DEVSPACE_KILL_SWITCH: "false",
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
});
