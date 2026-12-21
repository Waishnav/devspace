import {
  DEVSPACE_SETUP_SKILL_CONTENT,
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  DEVSPACE_VERIFY_WORKFLOW_TEMPLATE,
  detectRepoSetupState,
  distillCiLog,
  extractCommandOutputTail,
  workflowDeclaresCommandInput,
} from "@devspace/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

describe("the verify workflow template", () => {
  const lines = DEVSPACE_VERIFY_WORKFLOW_TEMPLATE.split("\n");

  it("never interpolates an input into a script: inputs reach the job only as environment values", () => {
    for (const line of lines.filter((candidate) => candidate.includes("inputs."))) {
      const isEnvValue = /^\s+DEVSPACE_[A-Z]+: \$\{\{ inputs\.\w+ \}\}$/.test(line);
      const isCondition = /^\s+if: inputs\.\w+ [!=]= ''$/.test(line);

      expect(isEnvValue || isCondition, line).toBe(true);
    }

    expect(lines.some((line) => line.trim() === 'run: bash -lc "$DEVSPACE_CMD" < /dev/null')).toBe(true);
  });

  it("is dispatch-only, read-only, secret-free, time-boxed and one run per ref", () => {
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).not.toMatch(/^\s*(push|pull_request|schedule):/m);
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).not.toContain("secrets.");
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).toContain("permissions:\n  contents: read\n");
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).toContain("timeout-minutes: 5");
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).toContain("group: devspace-${{ github.ref }}\n  cancel-in-progress: true");
    expect(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).toContain("CI: true");
    expect(DEVSPACE_SETUP_SKILL_CONTENT).toContain(DEVSPACE_VERIFY_WORKFLOW_TEMPLATE);
  });

  it("is recognized as supporting --cmd once on the default branch", () => {
    const state = detectRepoSetupState([DEVSPACE_VERIFY_WORKFLOW_PATH, "package.json"], DEVSPACE_VERIFY_WORKFLOW_TEMPLATE);

    expect(state).toMatchObject({ hasDevspaceWorkflow: true, supportsVerifyCommand: true, hasDevspaceDevcontainer: false });
    expect(detectRepoSetupState(["package.json"], DEVSPACE_VERIFY_WORKFLOW_TEMPLATE).supportsVerifyCommand).toBe(false);
  });
});

describe("workflowDeclaresCommandInput", () => {
  const inputName = fc.constantFrom("target", "command", "commands", "cmd", "ref", "subcommand");

  it("is true exactly when workflow_dispatch declares an input named command", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(inputName, { maxLength: 5 }),
        fc.boolean(),
        fc.boolean(),
        (inputs, commandElsewhere, quoted) => {
          const yaml = [
            "name: verify",
            "on:",
            "  workflow_dispatch:",
            ...(inputs.length > 0 ? ["    inputs:"] : []),
            ...inputs.flatMap((name) => [
              `      ${quoted ? `"${name}"` : name}:`,
              "        # a comment",
              "        type: string",
              `        default: ""`,
            ]),
            "jobs:",
            "  verify:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: some/action@v1",
            "        with:",
            // An unrelated `command` key must not count.
            ...(commandElsewhere ? ["          command: npm test"] : []),
            "          other: 1",
          ].join("\n");

          expect(workflowDeclaresCommandInput(yaml)).toBe(inputs.includes("command"));
        },
      ),
    );
  });
});

describe("job log extraction", () => {
  const stamp = (line: string) => `2026-01-01T00:00:00.0000000Z ${line}`;
  const outputLine = fc.string({ unit: fc.constantFrom(..."abc 019#:-'"), maxLength: 30 }).map((line) => `out ${line}`);

  it("returns the last 30 lines the command step printed, and nothing from other steps", () => {
    fc.assert(
      fc.property(fc.array(outputLine, { minLength: 1, maxLength: 80 }), fc.boolean(), (output, cleanup) => {
        const log = [
          stamp("##[group]Run actions/checkout@v4"),
          stamp("checkout noise"),
          stamp("##[endgroup]"),
          stamp('##[group]Run bash -lc "$DEVSPACE_CMD" < /dev/null'),
          stamp('\u001b[36;1mbash -lc "$DEVSPACE_CMD" < /dev/null\u001b[0m'),
          stamp("env:"),
          stamp("  DEVSPACE_CMD: npm test"),
          stamp("##[endgroup]"),
          ...output.map(stamp),
          stamp(cleanup ? "Post job cleanup." : "##[group]Run echo next step"),
          stamp("after the step"),
        ].join("\n");

        expect(extractCommandOutputTail(log)).toBe(output.slice(-30).join("\n"));
      }),
    );
  });

  it("finds no command step in a target-only log", () => {
    expect(extractCommandOutputTail([stamp("##[group]Run npm test"), stamp("##[endgroup]"), stamp("ok")].join("\n"))).toBeNull();
  });

  it("names the failing node:test case and its values", () => {
    const log = [
      "not ok 1 - slugify lowercases and hyphenates",
      "  ---",
      "  location: '/home/runner/work/app/app/test/slug.test.mjs:5:1'",
      "  name: 'AssertionError'",
      "  expected: 'hello-world'",
      "  actual: 'hello_world_'",
      "  operator: 'strictEqual'",
      "ok 2 - totalCents of nothing is zero",
      "##[error]Process completed with exit code 1.",
      "[command]/usr/bin/git version",
    ]
      .map(stamp)
      .join("\n");

    const distilled = distillCiLog(log);

    expect(distilled).toContain("not ok 1 - slugify lowercases and hyphenates");
    expect(distilled).toContain("slug.test.mjs:5:1");
    expect(distilled).toContain("actual: 'hello_world_'");
    expect(distilled).not.toContain("[command]");
  });
});
