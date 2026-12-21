#!/usr/bin/env node
import { readConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { Runner, RUNNER_VERSION } from "./runner.ts";

const HELP = `devspace-runner ${RUNNER_VERSION}

Serves DevSpace workspaces from inside a GitHub Codespace. Dials out to
DevSpace over a WebSocket; it never listens on a port.

Environment:
  DEVSPACE_RUNNER_TOKEN         runner credential: the Codespace's own $GITHUB_TOKEN
  CODESPACE_NAME                set by GitHub
  GITHUB_REPOSITORY             set by GitHub (owner/name)
  DEVSPACE_RUNNER_URL           default wss://mcp.devspace.run/api/runner/ws
  DEVSPACE_REPO_DIR             repository checkout (default: current directory)
  DEVSPACE_RUNNER_IDLE_MINUTES  exit after this long without requests (default 30)
`;

async function main(): Promise<number> {
  const arg = process.argv[2];

  if (arg === "--version" || arg === "-v") {
    process.stdout.write(`${RUNNER_VERSION}\n`);

    return 0;
  }

  if (arg === "--help" || arg === "-h") {
    process.stdout.write(HELP);

    return 0;
  }

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);

  if (major < 22 || (major === 22 && minor < 19)) {
    process.stderr.write(`devspace-runner needs Node 22.19 or newer (found ${process.versions.node}).\n`);

    return 1;
  }

  const result = readConfig(process.env, process.cwd());

  if (!result.ok) {
    process.stderr.write(`devspace-runner: ${result.errors.join("; ")}\n`);

    return 1;
  }

  const logger = createLogger([result.config.token]);
  const runner = await Runner.create({ ...result.config, logger });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void runner.stop("signal"));
  }

  await runner.run();

  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: Error) => {
    process.stderr.write(`devspace-runner: ${error.message}\n`);
    process.exit(1);
  },
);
