import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Node tests by default; `test/workerd` runs inside workerd to prove Workers compatibility.
export default defineConfig({
  test: {
    projects: [
      { test: { name: "node", include: ["test/*.test.ts"] } },
      {
        plugins: [cloudflareTest({ miniflare: { compatibilityDate: "2026-04-01" } })],
        test: { name: "workerd", include: ["test/workerd/*.test.ts"] },
      },
    ],
  },
});
