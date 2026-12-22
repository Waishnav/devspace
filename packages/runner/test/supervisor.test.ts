import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runnerLaunchScript, runnerSupervisorScript } from "@devspace/core";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers.ts";

describe("runner supervisor", () => {
  it("restarts a runner that exits, with growing delays, for as long as the supervisor lives", async () => {
    const dir = tempDir("supervisor");
    const supervisor = path.join(dir, "supervise.sh");
    const fakeNode = path.join(dir, "node");
    const starts = path.join(dir, "starts.log");
    writeFileSync(supervisor, runnerSupervisorScript());
    // Stands in for `node devspace-runner.mjs`: records when it started, then dies at once.
    writeFileSync(fakeNode, `#!/usr/bin/env bash\ndate +%s%N >> "${starts}"\nexit 1\n`, { mode: 0o755 });

    const child = spawn("bash", [supervisor], {
      env: {
        ...process.env,
        DEVSPACE_RUNNER_NODE: fakeNode,
        DEVSPACE_RUNNER_BUNDLE: path.join(dir, "devspace-runner.mjs"),
        DEVSPACE_SUPERVISOR_INITIAL_DELAY_SECONDS: "0.1",
        DEVSPACE_SUPERVISOR_MAX_DELAY_SECONDS: "0.4",
      },
      stdio: "ignore",
    });

    await new Promise((resolve) => setTimeout(resolve, 2500));
    child.kill("SIGTERM");

    const times = readFileSync(starts, "utf8").trim().split("\n").map((line) => Number(line) / 1e6);
    expect(times.length).toBeGreaterThanOrEqual(4);

    const gaps = times.slice(1).map((time, index) => time - (times[index] ?? time));
    // Backoff: the third gap is longer than the first, and none exceeds the cap by much.
    expect(gaps[2]).toBeGreaterThan(gaps[0] ?? 0);
    expect(Math.max(...gaps)).toBeLessThan(1000);
  });
});

describe("runner supervisor after an intentional exit", () => {
  it("does not restart a runner that exited cleanly (shutdown, idle or signal), and exits itself", async () => {
    const dir = tempDir("supervisor-clean");
    const supervisor = path.join(dir, "supervise.sh");
    const fakeNode = path.join(dir, "node");
    const starts = path.join(dir, "starts.log");
    writeFileSync(supervisor, runnerSupervisorScript());
    // Stands in for a runner that DevSpace told to shut down: it exits 0.
    writeFileSync(fakeNode, `#!/usr/bin/env bash\ndate +%s%N >> "${starts}"\nexit 0\n`, { mode: 0o755 });

    const child = spawn("bash", [supervisor], {
      env: {
        ...process.env,
        DEVSPACE_RUNNER_NODE: fakeNode,
        DEVSPACE_RUNNER_BUNDLE: path.join(dir, "devspace-runner.mjs"),
        DEVSPACE_SUPERVISOR_INITIAL_DELAY_SECONDS: "0.1",
        DEVSPACE_SUPERVISOR_MAX_DELAY_SECONDS: "0.4",
      },
      stdio: "ignore",
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolve(null);
      }, 2000);

      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("runner launch", () => {
  it("survives its caller's process group being killed the moment the launch returns", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const dir = tempDir("launch");
      const fakeNode = path.join(dir, "node");
      const beats = path.join(dir, "beats.log");
      // A loaded machine (a Codespace being created installs features meanwhile) may not schedule
      // the forked child for a while: model it with a nohup that waits before detaching.
      const slowNohup = path.join(dir, "nohup");
      writeFileSync(slowNohup, `#!/usr/bin/env bash\nsleep 0.3\nexec "$(PATH=/usr/bin:/bin command -v nohup)" "$@"\n`, { mode: 0o755 });
      writeFileSync(fakeNode, `#!/usr/bin/env bash\necho $PPID > "${dir}/supervisor.pid"\nwhile :; do echo beat >> "${beats}"; sleep 0.05; done\n`, { mode: 0o755 });

      // As the devcontainer CLI does: the lifecycle command runs in its own group, and the whole
      // group is killed the instant the command returns.
      const caller = spawn("bash", ["-c", `${runnerLaunchScript()}\nkill -KILL 0`], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, dir, log: path.join(dir, "runner.log"), DEVSPACE_RUNNER_NODE: fakeNode, DEVSPACE_RUNNER_BUNDLE: "unused" },
      });

      await new Promise((resolve) => caller.on("exit", resolve));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const before = readFileSync(beats, "utf8").length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readFileSync(beats, "utf8").length, `attempt ${attempt}`).toBeGreaterThan(before);
      // The supervisor's TERM trap stops its runner too.
      process.kill(Number(readFileSync(path.join(dir, "supervisor.pid"), "utf8")), "SIGTERM");
    }
  }, 30_000);
});
