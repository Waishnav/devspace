/**
 * `pnpm qa:dev`: runs this worktree's MCP Worker and web app on the loopback
 * ports `pnpm dev:seed` chose, so a worktree never binds the primary
 * checkout's 7677/7678. Stops both servers when it receives SIGINT/SIGTERM.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { MCP_ROOT, WEB_ROOT, readQaState, runMain } from "./lib.ts";

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.once("error", () => resolvePort(false));
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);

      if (response.status < 500) return true;
    } catch {
      // not up yet
    }

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }

  return false;
}

function start(label: string, cwd: string, args: ReadonlyArray<string>): ChildProcess {
  // Own process group, so stopping kills pnpm, wrangler/vite and workerd together.
  const child = spawn("pnpm", ["exec", ...args], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });

  const prefix = (chunk: Buffer) =>
    chunk
      .toString()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => `[${label}] ${line}\n`)
      .join("");

  child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(prefix(chunk)));
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(prefix(chunk)));

  return child;
}

async function main(): Promise<void> {
  const state = readQaState();

  if (!state) throw new Error("This worktree is not seeded. Run `pnpm dev:seed` first.");

  for (const port of [state.mcpPort, state.webPort]) {
    if (await portInUse(port)) {
      throw new Error(`Port ${port} is already in use; this worktree's servers may already be running. Stop them first.`);
    }
  }

  // The Worker serves the runner bundle to Codespaces as text; it must exist before wrangler bundles.
  const built = spawnSync("pnpm", ["--filter", "@devspace/runner", "build"], { stdio: "inherit" });

  if (built.status !== 0) throw new Error("Building @devspace/runner failed.");

  const mcpUrl = `http://127.0.0.1:${state.mcpPort}`;
  const appUrl = `http://127.0.0.1:${state.webPort}`;

  const children = [
    start("mcp", MCP_ROOT, [
      "wrangler",
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(state.mcpPort),
      "--inspector-port",
      String(state.inspectorPort),
    ]),
    start("web", WEB_ROOT, ["vite", "dev", "--host", "127.0.0.1", "--port", String(state.webPort), "--strictPort"]),
  ];

  let stopping = false;

  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;

    for (const child of children) {
      if (child.pid !== undefined && child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    }

    setTimeout(() => process.exit(code), 1500).unref();
  };

  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));

  for (const child of children) {
    child.on("exit", (code) => {
      if (!stopping) {
        console.error(`A dev server exited (code ${code}); stopping the other.`);
        stop(code ?? 1);
      }
    });
  }

  const [mcpUp, webUp] = await Promise.all([waitForHttp(`${mcpUrl}/health`, 90_000), waitForHttp(appUrl, 90_000)]);

  if (!mcpUp || !webUp) {
    console.error(`Servers did not come up in time (mcp: ${mcpUp}, web: ${webUp}).`);
    stop(1);

    return;
  }

  console.log(`QA dev servers ready (pid ${process.pid}).`);
  console.log(`MCP: ${mcpUrl}`);
  console.log(`App: ${appUrl}`);
}

await runMain(main);
