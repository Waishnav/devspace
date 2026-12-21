import { createGitHubGateway, VERIFY_POLL_INTERVAL_MS, type VerifyClock } from "@devspace/github";
import type { VerifyRunResult } from "@devspace/core";
import { Effect } from "effect";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Model-based tests of `devspace verify` against a fake GitHub Actions API. Time is virtual and
 * GitHub answers instantly, so the n-th poll of a run happens at exactly n poll intervals and the
 * expected result of any script of GitHub answers can be computed from the script alone.
 */

const REPO = "acme/app";
const SHADOW_REF = "devspace-verify/ws_model";
const COMMIT = "c".repeat(40);
const RUN_ID = 9001;

type Conclusion = "success" | "failure" | "cancelled" | "timed_out";

/** What one `GET /actions/runs/:id` for our run answers. */
type RunAnswer =
  | { readonly kind: "queued" }
  | { readonly kind: "in_progress" }
  | { readonly kind: "completed"; readonly conclusion: Conclusion }
  | { readonly kind: "error"; readonly status: 429 | 500 | 502 | 503 | 403 }
  | { readonly kind: "network" }
  /** GitHub has not caught up with a run it just reported creating. */
  | { readonly kind: "missing" };

/** What one listing of runs answers, before our run is found. */
type ListAnswer = "absent" | "present" | "error";

interface DecoyRun {
  readonly id: number;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly conclusion: Conclusion;
}

/** Runs that are not ours: another workspace, a stale commit, the same commit on another ref. */
const DECOYS: ReadonlyArray<DecoyRun> = [
  { id: 7001, head_branch: "devspace-verify/ws_other", head_sha: "d".repeat(40), conclusion: "success" },
  { id: 7002, head_branch: SHADOW_REF, head_sha: "e".repeat(40), conclusion: "failure" },
  { id: 7003, head_branch: "main", head_sha: COMMIT, conclusion: "success" },
];

const markerOf = (runId: number) => `LOG-MARKER-RUN-${runId}`;

const progress = fc.oneof(
  fc.constant<RunAnswer>({ kind: "queued" }),
  fc.constant<RunAnswer>({ kind: "in_progress" }),
  fc.record({ kind: fc.constant("error" as const), status: fc.constantFrom(429, 500, 502, 503, 403) }),
  fc.constant<RunAnswer>({ kind: "network" }),
);

const conclusion = fc.constantFrom<Conclusion>("success", "failure", "cancelled", "timed_out");

/** A run's answers: maybe a lag prefix, progress, and maybe completion (which then sticks). */
const runScript = (allowMissing: boolean) =>
  fc
    .tuple(
      allowMissing ? fc.nat({ max: 3 }) : fc.constant(0),
      fc.array(progress, { maxLength: 12 }),
      fc.option(conclusion, { nil: undefined }),
    )
    .map(([missing, middle, done]): ReadonlyArray<RunAnswer> => [
      ...Array.from({ length: missing }, () => ({ kind: "missing" as const })),
      ...middle,
      ...(done === undefined ? [] : [{ kind: "completed" as const, conclusion: done }]),
    ]);

const stateOf = (answer: RunAnswer) =>
  answer.kind === "completed"
    ? answer.conclusion === "success"
      ? "passed"
      : answer.conclusion === "cancelled"
        ? "cancelled"
        : "failed"
    : answer.kind === "queued" || answer.kind === "in_progress"
      ? answer.kind
      : null;

const isTerminal = (state: string | null) => state === "passed" || state === "failed" || state === "cancelled";

type FakeValue = string | number | null | FakeBody | ReadonlyArray<FakeValue>;

/** A JSON body the fake GitHub answers with. */
interface FakeBody {
  readonly [key: string]: FakeValue;
}

interface FakeGitHub {
  readonly clock: VerifyClock;
  readonly restore: () => void;
}

/**
 * Installs the fake. `withRunDetails` chooses whether the dispatch answers with the run id;
 * without it, verify has to find the run in listings.
 */
function installFakeGitHub(opts: {
  readonly runAnswers: ReadonlyArray<RunAnswer>;
  readonly listAnswers: ReadonlyArray<ListAnswer>;
  readonly withRunDetails: boolean;
}): FakeGitHub {
  let now = 0;
  let runCalls = 0;
  let listCalls = 0;
  const realFetch = globalThis.fetch;

  const json = (body: FakeBody, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const answerAt = <T,>(answers: ReadonlyArray<T>, index: number, fallback: T): T =>
    answers[Math.min(index, answers.length - 1)] ?? fallback;

  const ourRun = (answer: RunAnswer) => ({
    id: RUN_ID,
    name: "DevSpace Verify",
    head_branch: SHADOW_REF,
    head_sha: COMMIT,
    event: "workflow_dispatch",
    html_url: `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
    status: answer.kind === "completed" ? "completed" : answer.kind === "in_progress" ? "in_progress" : "queued",
    conclusion: answer.kind === "completed" ? answer.conclusion : null,
  });

  const decoyRun = (decoy: DecoyRun) => ({
    ...decoy,
    name: "DevSpace Verify",
    event: "workflow_dispatch",
    html_url: `https://github.com/${REPO}/actions/runs/${decoy.id}`,
    status: "completed",
  });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);

    if (url.hostname !== "api.github.com") {
      return realFetch(input, init);
    }

    const path = url.pathname.replace(`/repos/${REPO}`, "");

    if (request.method === "POST" && path === "/actions/workflows/devspace-verify.yml/dispatches") {
      return opts.withRunDetails ? json({ workflow_run_id: RUN_ID }) : new Response(null, { status: 204 });
    }

    if (path === "/actions/workflows/devspace-verify.yml/runs") {
      const answer = answerAt(opts.listAnswers, listCalls, "absent");
      listCalls += 1;

      if (answer === "error") {
        return json({ message: "Server Error" }, 502);
      }

      // Unfiltered on purpose: verify must pick its own run out of whatever GitHub lists.
      const runs = DECOYS.map(decoyRun);

      return json({
        total_count: runs.length + 1,
        workflow_runs: answer === "present" ? [...runs, ourRun({ kind: "queued" })] : runs,
      });
    }

    const runMatch = /^\/actions\/runs\/(\d+)$/.exec(path);

    if (runMatch) {
      const id = Number(runMatch[1]);
      const decoy = DECOYS.find((run) => run.id === id);

      if (decoy) {
        return json(decoyRun(decoy));
      }

      const answer = answerAt(opts.runAnswers, runCalls, { kind: "queued" });
      runCalls += 1;

      switch (answer.kind) {
        case "error":
          return json({ message: answer.status === 403 ? "API rate limit exceeded" : "Server Error" }, answer.status);
        case "network":
          throw new TypeError("Network connection lost.");
        case "missing":
          return json({ message: "Not Found" }, 404);
        default:
          return json(ourRun(answer));
      }
    }

    const jobsMatch = /^\/actions\/runs\/(\d+)\/jobs$/.exec(path);

    if (jobsMatch) {
      const id = Number(jobsMatch[1]);
      const final = opts.runAnswers.at(-1);
      const jobConclusion = id === RUN_ID && final?.kind === "completed" ? final.conclusion : "success";

      return json({
        total_count: 1,
        jobs: [
          {
            id: id * 10,
            name: "verify",
            conclusion: jobConclusion,
            steps: [{ name: "DevSpace command", conclusion: jobConclusion === "success" ? "success" : "failure" }],
          },
        ],
      });
    }

    const logMatch = /^\/actions\/jobs\/(\d+)\/logs$/.exec(path);

    if (logMatch) {
      const runId = Number(logMatch[1]) / 10;

      const log = [
        `2026-01-01T00:00:00.0000000Z ##[group]Run bash -lc "$DEVSPACE_CMD" < /dev/null`,
        `2026-01-01T00:00:00.0000000Z ##[endgroup]`,
        `2026-01-01T00:00:01.0000000Z not ok 1 - ${markerOf(runId)}`,
        `2026-01-01T00:00:01.0000000Z ##[error]Process completed with exit code 1.`,
        `2026-01-01T00:00:02.0000000Z Post job cleanup.`,
      ].join("\n");

      return new Response(log, { status: 200, headers: { "content-type": "text/plain" } });
    }

    return json({ message: "Not Found" }, 404);
  });

  return {
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    restore: () => spy.mockRestore(),
  };
}

/** The status verify must report after polling `answers` at polls 0..n, n = min(first terminal, last poll in time). */
function expectedStatus(answers: ReadonlyArray<RunAnswer>, firstPoll: number, deadlineMs: number) {
  let known: string | null = null;

  for (let poll = 0; (firstPoll + poll) * VERIFY_POLL_INTERVAL_MS <= deadlineMs; poll += 1) {
    const answer = answers[Math.min(poll, answers.length - 1)] ?? { kind: "queued" as const };
    known = stateOf(answer) ?? known;

    if (isTerminal(known)) {
      return { status: known, terminal: true };
    }
  }

  return { status: known ?? "queued", terminal: false };
}

function checkResult(
  result: VerifyRunResult,
  expected: { readonly status: string; readonly terminal: boolean },
  elapsedMs: number,
  deadlineMs: number,
) {
  expect(result.runId).toBe(String(RUN_ID));
  expect(result.status).toBe(expected.status);
  expect(elapsedMs).toBeLessThanOrEqual(deadlineMs);

  const logs = `${result.distilledLog ?? ""}\n${result.commandOutput ?? ""}`;

  for (const decoy of DECOYS) {
    expect(logs).not.toContain(markerOf(decoy.id));
  }

  if (!expected.terminal) {
    expect(result.summary).toContain(`devspace verify --resume ${RUN_ID}`);
  }

  if (result.status === "failed") {
    expect(result.distilledLog).toContain(markerOf(RUN_ID));
  }

  if (result.status === "passed") {
    expect(result.commandOutput).toContain(markerOf(RUN_ID));
  }
}

let fake: FakeGitHub | undefined;

afterEach(() => fake?.restore());

describe("devspace verify against any sequence of GitHub Actions answers", () => {
  it("dispatch with run details: reports the dispatched run's status, or its resumable id, within the wait", async () => {
    await fc.assert(
      fc.asyncProperty(runScript(true), fc.integer({ min: 0, max: 25 }), async (runAnswers, waitSeconds) => {
        fake?.restore();
        fake = installFakeGitHub({ runAnswers, listAnswers: [], withRunDetails: true });
        const gateway = createGitHubGateway("ghu_test", { clock: fake.clock });

        const result = await Effect.runPromise(
          gateway.verifyShadowRef({
            repo: REPO,
            shadowRef: SHADOW_REF,
            commitSha: COMMIT,
            target: "all",
            command: "npm test",
            hasDevspaceWorkflow: true,
            waitSeconds,
          }),
        );

        const deadlineMs = waitSeconds * 1000;

        checkResult(result, expectedStatus(runAnswers, 0, deadlineMs), fake.clock.now(), deadlineMs);
      }),
      { numRuns: 150 },
    );
  });

  it("dispatch without run details: finds only its own run among others, then polls it within the same wait", async () => {
    const listScript = fc
      .tuple(fc.array(fc.constantFrom<ListAnswer>("absent", "error"), { maxLength: 10 }), fc.boolean())
      .map(([before, appears]): ReadonlyArray<ListAnswer> => [...before, appears ? "present" : "absent"]);

    await fc.assert(
      fc.asyncProperty(
        runScript(false),
        listScript,
        fc.integer({ min: 0, max: 25 }),
        async (runAnswers, listAnswers, waitSeconds) => {
          fake?.restore();
          fake = installFakeGitHub({ runAnswers, listAnswers, withRunDetails: false });
          const gateway = createGitHubGateway("ghu_test", { clock: fake.clock });

          const result = await Effect.runPromise(
            gateway.verifyShadowRef({
              repo: REPO,
              shadowRef: SHADOW_REF,
              commitSha: COMMIT,
              target: "all",
              command: "npm test",
              hasDevspaceWorkflow: true,
              waitSeconds,
            }),
          );

          const deadlineMs = waitSeconds * 1000;
          const foundAt = listAnswers.indexOf("present");

          if (foundAt === -1 || foundAt * VERIFY_POLL_INTERVAL_MS > deadlineMs) {
            expect(result).toMatchObject({ runId: "pending", status: "queued" });
            expect(fake.clock.now()).toBeLessThanOrEqual(deadlineMs);

            return;
          }

          checkResult(result, expectedStatus(runAnswers, foundAt, deadlineMs), fake.clock.now(), deadlineMs);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("resume never turns a missing run into a pending result", async () => {
    fake = installFakeGitHub({ runAnswers: [{ kind: "missing" }], listAnswers: [], withRunDetails: true });
    const gateway = createGitHubGateway("ghu_test", { clock: fake.clock });

    const exit = await Effect.runPromiseExit(gateway.pollVerifyRun(REPO, String(RUN_ID), 25));

    expect(exit._tag).toBe("Failure");
  });
});
