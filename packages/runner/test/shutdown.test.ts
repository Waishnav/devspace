import type { RunnerToServerFrame } from "@devspace/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBundle, FakeServer, ok, startRunner, type RunningRunner } from "./fake-server.ts";
import { makeRepo, type TempRepo } from "./helpers.ts";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

// Every process of the command reports its pid; all of them ignore SIGTERM,
// so only an escalation to SIGKILL can end them.
const STUBBORN = "trap '' TERM; echo pid:$$; (trap '' TERM; sleep 60) & echo pid:$!; (trap '' TERM; sleep 60) & echo pid:$!; wait";

describe("shutdown law", () => {
  let repo: TempRepo;
  const runners: RunningRunner[] = [];

  beforeAll(() => {
    buildBundle();
    repo = makeRepo({ "file.txt": "base\n" });
  });

  afterAll(() => {
    for (const runner of runners) runner.child.kill("SIGKILL");
    repo.cleanup();
  });

  for (const how of ["SIGTERM", "shutdown frame"] as const) {
    it(`leaves no command process behind, within a bounded time, after ${how}`, async () => {
      const server = new FakeServer();
      await new Promise((resolve) => server.wss.once("listening", resolve));
      const runner = startRunner(server, repo.dir);
      runners.push(runner);

      try {
        await server.next((frame): frame is Extract<RunnerToServerFrame, { type: "hello" }> => frame.type === "hello");
        ok(await server.request({ type: "handoff_in", id: "in", workspaceId: `ws-${how.length}`, repository: "octo/fixture", baseSha: repo.sha, files: [] }), "handoff_in");
        ok(await server.request({ type: "exec_request", id: "x", execId: "stubborn", workspaceId: `ws-${how.length}`, command: STUBBORN }), "exec_started");

        let output = "";

        while ((output.match(/pid:/g) ?? []).length < 3) {
          const frame = await server.next((candidate): candidate is Extract<RunnerToServerFrame, { type: "exec_output" }> => candidate.type === "exec_output");
          output += frame.data;
        }

        const pids = [...output.matchAll(/pid:(\d+)/g)].map((match) => Number(match[1]));
        const startedAt = Date.now();

        if (how === "SIGTERM") runner.child.kill("SIGTERM");
        else server.send({ type: "shutdown", reason: "test" });

        expect(await runner.exited).toBe(0);
        expect(Date.now() - startedAt).toBeLessThan(15_000);
        // The runner does not exit until its commands are gone.
        expect(pids.filter(alive)).toEqual([]);
      } finally {
        server.wss.close();
      }
    }, 30_000);
  }
});
