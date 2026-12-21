import type { D1Migration } from "cloudflare:test";
import type { WorkerEnv } from "../src/env.ts";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      readonly TEST_MIGRATIONS: D1Migration[];
      readonly MIGRATION_DB: D1Database;
    }

    interface GlobalProps {
      mainModule: typeof import("../src/index.ts");
      durableNamespaces: "WorkspaceDO" | "RepoRunnerDO";
    }
  }
}

export {};
