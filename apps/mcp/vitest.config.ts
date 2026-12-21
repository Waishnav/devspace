import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-secret-key-for-vitest-32chars!",
          GITHUB_CLIENT_ID: "test-gh-client-id",
          GITHUB_CLIENT_SECRET: "test-gh-client-secret",
          DEVSPACE_DEV_TOKEN: "dev-test-token-123",
          AUTONOMOUS_JOBS_ENABLED: "false",
          DEVSPACE_KILL_SWITCH: "false",
        },
      },
    }),
  ],
});
