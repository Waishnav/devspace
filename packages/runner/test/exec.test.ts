import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ExecManager, type ExecFrame } from "../src/exec.ts";

type Result = Extract<ExecFrame, { type: "exec_result" }>;

function harness(killGraceMs = 300) {
  const frames: ExecFrame[] = [];
  const waiters = new Map<string, (result: Result) => void>();

  const manager = new ExecManager({
    env: process.env,
    killGraceMs,
    emit: (frame) => {
      frames.push(frame);

      if (frame.type === "exec_result") waiters.get(frame.execId)?.(frame);
    },
  });

  const result = (execId: string) => new Promise<Result>((resolve) => waiters.set(execId, resolve));

  const output = (execId: string) =>
    frames.flatMap((frame) => (frame.type === "exec_output" && frame.execId === execId ? [frame.data] : [])).join("");

  return { manager, frames, result, output };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function eventuallyGone(pids: number[]): Promise<number[]> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (pids.every((pid) => !alive(pid))) return [];
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return pids.filter(alive);
}

// A command that reports the pid of every process it starts, nested `depth`
// levels deep, optionally ignoring SIGTERM so only the SIGKILL escalation works.
function spawnTree(depth: number, width: number, ignoreTerm: boolean): string {
  const trap = ignoreTerm ? "trap '' TERM; " : "";
  let inner = `${trap}sleep 300`;

  for (let level = 0; level < depth; level += 1) {
    const children = Array.from({ length: width }, () => `(${inner}) & echo pid:$!;`).join(" ");
    inner = `${trap}${children} wait`;
  }

  return `echo pid:$$; ${inner}`;
}

const pidsIn = (text: string) => [...text.matchAll(/pid:(\d+)/g)].map((match) => Number(match[1]));

describe("exec", () => {
  it("a command that spawns children is fully gone after timeout or cancel", async () => {
    let n = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 2 }),
        fc.boolean(),
        fc.constantFrom("timeout" as const, "cancel" as const),
        async (depth, width, ignoreTerm, how) => {
          const { manager, result, output } = harness();
          const execId = `tree-${n++}`;
          const done = result(execId);
          manager.start({
            execId,
            workspaceId: "ws",
            cwd: process.cwd(),
            command: spawnTree(depth, width, ignoreTerm),
            timeoutMs: how === "timeout" ? 400 : undefined,
          });

          if (how === "cancel") {
            await new Promise((resolve) => setTimeout(resolve, 300));
            manager.cancel(execId);
          }

          const final = await done;
          const pids = pidsIn(output(execId));
          expect(pids.length).toBeGreaterThan(0);
          expect(final.reason).toBe(how === "timeout" ? "timeout" : "cancelled");
          expect(await eventuallyGone(pids)).toEqual([]);
          expect(manager.isBusy("ws")).toBe(false);
        },
      ),
      { numRuns: 12 },
    );
  }, 60_000);

  it("a command that exits leaves no background process behind", async () => {
    const { manager, result, output } = harness();
    const done = result("bg");
    manager.start({ execId: "bg", workspaceId: "ws", cwd: process.cwd(), command: "sleep 300 & echo pid:$!; echo done" });
    const final = await done;
    expect(final).toMatchObject({ reason: "exited", exitCode: 0 });
    expect(await eventuallyGone(pidsIn(output("bg")))).toEqual([]);
  });

  it("runs with CI=true", async () => {
    const { manager, result, output } = harness();
    const done = result("env");
    manager.start({ execId: "env", workspaceId: "ws", cwd: process.cwd(), command: 'echo "ci=$CI"' });
    await done;
    expect(output("env")).toContain("ci=true");
  });

  it("resuming from any offset replays exactly the suffix of the output", async () => {
    const { manager, result, frames } = harness();
    const done = result("resume");
    manager.start({
      execId: "resume",
      workspaceId: "ws",
      cwd: process.cwd(),
      command: 'for i in $(seq 1 200); do echo "line $i héllo"; echo "err $i" >&2; done',
    });
    const final = await done;

    const full = Buffer.concat(
      frames.flatMap((frame) => (frame.type === "exec_output" ? [Buffer.from(frame.data)] : [])),
    );

    expect(full.length).toBe(final.outputBytes);

    fc.assert(
      fc.property(fc.integer({ min: 0, max: full.length }), (offset) => {
        const replayed: ExecFrame[] = [];
        manager.setEmitter((frame) => replayed.push(frame));
        expect(manager.start({ execId: "resume", workspaceId: "ws", cwd: process.cwd(), command: "false", fromOffset: offset })).toEqual({ resumed: true });

        const data = Buffer.concat(
          replayed.flatMap((frame) => (frame.type === "exec_output" ? [Buffer.from(frame.data)] : [])),
        );

        // Replay ends with the same result, and never re-runs the command.
        expect(replayed.at(-1)).toEqual(final);
        // Mid-character offsets may decode to a replacement char; compare on clean boundaries.
        const expected = full.subarray(offset);

        if ((expected[0] ?? 0) < 0x80 || (expected[0] ?? 0) >= 0xc0) {
          expect(data.toString("utf8")).toBe(expected.toString("utf8"));
        }
      }),
      { numRuns: 200 },
    );
  });
});
