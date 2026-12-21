/**
 * `pnpm dev:seed [--reset]`: gives this worktree its own local Cloudflare state
 * and local-only configuration, so QA never touches the primary checkout's
 * servers, tunnel or data.
 *
 * - Copies the primary checkout's `apps/mcp/.wrangler/state` (D1, Durable
 *   Objects) once; SQLite files are copied with the online backup API so a
 *   running primary server is safe to copy from. Later runs keep this
 *   worktree's state unless `--reset` is passed.
 * - Writes `apps/mcp/.dev.vars` and `apps/web/.env.local` from the primary's,
 *   with loopback origins on free ports and a QA bootstrap secret unique to
 *   this worktree. Ports and secret survive re-runs.
 * - Applies D1 migrations from this worktree's code.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { dirname, join, relative } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import {
  DEFAULT_QA_REPOSITORY,
  MCP_DEV_VARS,
  MCP_ROOT,
  PRIMARY_PORTS,
  QA_STATE_FILE,
  type QaState,
  REPO_ROOT,
  STATE_DIR,
  WEB_ENV_LOCAL,
  git,
  parseCli,
  primaryCheckoutRoot,
  readEnvFile,
  readQaState,
  runMain,
} from "./lib.ts";

async function snapshotTree(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });

  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);

    if (entry.isDirectory()) {
      await snapshotTree(from, to);
    } else if (entry.name.endsWith(".sqlite-wal") || entry.name.endsWith(".sqlite-shm")) {
      // Folded into the .sqlite copy by the backup below.
    } else if (entry.name.endsWith(".sqlite")) {
      const database = new DatabaseSync(from, { readOnly: true });

      try {
        await backup(database, to);
      } finally {
        database.close();
      }
    } else if (entry.isFile()) {
      await copyFile(from, to);
    } else {
      throw new Error(`Unsupported entry in Wrangler state: ${from}`);
    }
  }
}

function freePort(taken: ReadonlySet<number>): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      // SAFETY: a TCP server listening on host:port reports an AddressInfo, not a pipe name.
      const { port } = server.address() as AddressInfo;
      server.close(() => resolvePort(taken.has(port) ? freePort(taken) : port));
    });
  });
}

/** Copies an env file, dropping the keys we own and appending our values. */
function rewriteEnv(source: string, overrides: Record<string, string>): string {
  // Line-based so multi-line values (a PEM private key) pass through untouched.
  const kept = source
    .split("\n")
    .filter((line) => !Object.keys(overrides).some((key) => line.startsWith(`${key}=`)))
    .join("\n")
    .trimEnd();

  const added = Object.entries(overrides)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  return `${kept.length > 0 ? `${kept}\n\n` : ""}# Written by \`pnpm dev:seed\` for this worktree only. Do not copy elsewhere.\n${added}\n`;
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2), ["--reset", "--help"]);

  if (cli.switches.has("--help")) {
    console.log("Usage: pnpm dev:seed [--reset]\n\n  --reset  Replace this worktree's local state with a fresh copy of the primary checkout's (stop its servers first).");

    return;
  }

  const reset = cli.switches.has("--reset");

  const sourceRoot = primaryCheckoutRoot();

  if (sourceRoot === REPO_ROOT) {
    throw new Error("This is the primary checkout; it already owns the stable local state. Run dev:seed from a worktree.");
  }

  const sourceState = join(sourceRoot, relative(REPO_ROOT, STATE_DIR));
  const sourceDevVars = join(sourceRoot, relative(REPO_ROOT, MCP_DEV_VARS));
  const sourceEnvLocal = join(sourceRoot, relative(REPO_ROOT, WEB_ENV_LOCAL));

  if (!existsSync(sourceState) || !existsSync(sourceDevVars)) {
    throw new Error(`No local state at ${sourceState} (or no ${sourceDevVars}). Run DevSpace once in the primary checkout first.`);
  }

  const sourceCommit = git(sourceRoot, ["rev-parse", "HEAD"]);

  // 1. Local Cloudflare state.
  const previous = readQaState();
  let copiedState = false;

  if (reset || !existsSync(STATE_DIR)) {
    const staging = join(dirname(STATE_DIR), `.qa-staging-${process.pid}`);
    await rm(staging, { recursive: true, force: true });

    try {
      await snapshotTree(sourceState, staging);
      await rm(STATE_DIR, { recursive: true, force: true });
      await rename(staging, STATE_DIR);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }

    copiedState = true;
  }

  // 2. Ports: reuse this worktree's, never the primary's.
  const taken = new Set(PRIMARY_PORTS);
  const keepPorts = previous !== null;
  const mcpPort = keepPorts ? previous.mcpPort : await freePort(taken);
  taken.add(mcpPort);
  const webPort = keepPorts ? previous.webPort : await freePort(taken);
  taken.add(webPort);
  const inspectorPort = keepPorts ? previous.inspectorPort : await freePort(taken);
  const mcpUrl = `http://127.0.0.1:${mcpPort}`;
  const appUrl = `http://127.0.0.1:${webPort}`;

  // 3. Env files with local origins and this worktree's own QA secret.
  const sourceVars = await readFile(sourceDevVars, "utf8");
  const current = readEnvFile(MCP_DEV_VARS);
  const authSecret = readEnvFile(sourceDevVars).BETTER_AUTH_SECRET;
  const existingSecret = current.DEVSPACE_QA_BOOTSTRAP_SECRET;

  const secret =
    existingSecret && existingSecret.length >= 32 && existingSecret !== authSecret
      ? existingSecret
      : randomBytes(32).toString("hex");

  await writeFile(
    MCP_DEV_VARS,
    rewriteEnv(sourceVars, {
      APP_URL: appUrl,
      MCP_PUBLIC_URL: mcpUrl,
      DEVSPACE_QA_BOOTSTRAP_SECRET: secret,
      DEVSPACE_QA_REPOSITORY: current.DEVSPACE_QA_REPOSITORY || DEFAULT_QA_REPOSITORY,
    }),
    { mode: 0o600 },
  );
  await chmod(MCP_DEV_VARS, 0o600);
  const sourceEnv = existsSync(sourceEnvLocal) ? await readFile(sourceEnvLocal, "utf8") : "";
  await writeFile(WEB_ENV_LOCAL, rewriteEnv(sourceEnv, { VITE_MCP_URL: mcpUrl }));

  const state: QaState = {
    mcpPort,
    webPort,
    inspectorPort,
    sourceRoot,
    sourceCommit: copiedState ? sourceCommit : (previous?.sourceCommit ?? null),
    seededAt: copiedState ? new Date().toISOString() : (previous?.seededAt ?? new Date().toISOString()),
  };

  await mkdir(dirname(QA_STATE_FILE), { recursive: true });
  await writeFile(QA_STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);

  // 4. Migrations from this worktree's code (idempotent).
  const migrate = spawnSync(
    "pnpm",
    ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", STATE_DIR],
    { cwd: MCP_ROOT, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" } },
  );

  if (migrate.status !== 0) {
    throw new Error(`Local D1 migrations failed (exit ${migrate.status ?? migrate.signal}).`);
  }

  const stateInfo = await stat(STATE_DIR);
  console.log(
    copiedState
      ? `Copied local state from ${sourceRoot} @ ${sourceCommit.slice(0, 8)}.`
      : `Kept this worktree's local state (seeded ${state.seededAt}; pass --reset to recopy).`,
  );
  console.log(`State:  ${relative(REPO_ROOT, STATE_DIR)} (${stateInfo.isDirectory() ? "ok" : "missing"})`);
  console.log(`MCP:    ${mcpUrl}`);
  console.log(`App:    ${appUrl}`);
  console.log("Start both servers with `pnpm qa:dev`, then pass these exact origins to qa:browser and qa:mcp.");
}

await runMain(main);
