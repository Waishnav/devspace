import { env } from "cloudflare:workers";
import fc from "fast-check";
import { describe, expect, inject, it } from "vitest";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

const ORG = "org_rg";

function stubFor(workspaceId: string) {
  return env.WORKSPACE_DO.getByName(buildWorkspaceDoName(ORG, workspaceId));
}

async function hydrate(workspaceId: string, files: ReadonlyArray<{ path: string; content: string }>) {
  const result = await stubFor(workspaceId).hydrateFromSnapshot({
    operationId: `op_${workspaceId}`,
    workspaceId,
    organizationId: ORG,
    userId: "user_test",
    repo: "wyomlabs/rg-fixture",
    baseRef: "main",
    baseSha: "1111111111111111111111111111111111111111",
    skippedFilesCount: 0,
    files: files.map((file) => ({ path: file.path, content: file.content })),
  });

  if (!result.ok) {
    throw new Error(`hydrate failed: ${result.error}`);
  }
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function rg(workspaceId: string, command: string) {
  const result = await stubFor(workspaceId).execBash({ organizationId: ORG, command });

  if (!result.ok) {
    throw new Error(`execBash failed: ${result.error}`);
  }

  return result;
}

describe("workspace rg", () => {
  const oracle = inject("rgOracle");

  it.skipIf(!oracle.available)("matches real ripgrep for every supported flag combination on generated trees", async () => {
    const mismatches: string[] = [];
    let total = 0;

    for (const [index, tree] of oracle.trees.entries()) {
      const workspaceId = `ws_rg_oracle_${index}`;
      await hydrate(workspaceId, tree.files);

      for (const testCase of tree.cases) {
        total += 1;
        const result = await rg(workspaceId, `rg ${testCase.args.map(shellQuote).join(" ")}`);

        if (result.stdout !== testCase.stdout || result.exitCode !== testCase.exitCode) {
          mismatches.push(
            [
              `tree ${index}: rg ${testCase.args.join(" ")}`,
              `  expected exit ${testCase.exitCode}:\n${testCase.stdout}`,
              `  actual exit ${result.exitCode}:\n${result.stdout}${result.stderr}`,
            ].join("\n"),
          );
        }
      }
    }

    expect(total).toBeGreaterThan(0);
    expect(mismatches.slice(0, 5).join("\n\n")).toBe("");
  });

  it("refuses every unsupported flag with exit 2 and names it, instead of misreading its value", async () => {
    const workspaceId = "ws_rg_refuse";
    await hydrate(workspaceId, [
      { path: "src/a.ts", content: "3\nfoo 3\n" },
      { path: "src/b.ts", content: "foo\n" },
    ]);

    const unsupported: ReadonlyArray<readonly [string, string]> = [
      ["rg -U foo src", "-U"],
      ["rg -P foo src", "-P"],
      ["rg -S foo src", "-S"],
      ["rg -L foo src", "-L"],
      ["rg -H foo src", "-H"],
      ["rg --max-depth 2 foo src", "--max-depth"],
      ["rg --json foo src", "--json"],
      ["rg -in --sort path foo src", "--sort"],
      ["rg -lz foo src", "-z"],
      ["rg --count-matches foo src", "--count-matches"],
      ["rg -l -c foo src", "-c"],
      ["rg -o -v foo src", "-v"],
      ["rg -o -C 1 foo src", "-o"],
      ["rg -m 1 -A 2 foo src", "-m"],
      ["rg -A x foo src", "-A"],
      ["rg -t nosuchtype foo src", "nosuchtype"],
      ["rg -g '*.ts' -g '*.md' foo src", "-g"],
      ["rg -g 'src/*.ts' foo src", "-g"],
    ];

    for (const [command, named] of unsupported) {
      const result = await rg(workspaceId, command);

      expect({ command, exitCode: result.exitCode, stdout: result.stdout }).toEqual({ command, exitCode: 2, stdout: "" });
      expect(result.stderr, command).toContain(named);
    }
  });

  it("searches piped input when no path is given", async () => {
    const workspaceId = "ws_rg_stdin";
    await hydrate(workspaceId, [{ path: "a.txt", content: "foo in file\n" }]);

    const piped = await rg(workspaceId, "printf 'alpha\\nfoo one\\nbeta\\nFOO two\\n' | rg -i foo");
    expect(piped.stdout).toBe("2:foo one\n4:FOO two\n");
    expect(piped.exitCode).toBe(0);

    const counted = await rg(workspaceId, "printf 'alpha\\nfoo\\n' | rg -c -v foo");
    expect(counted.stdout).toBe("1\n");
  });

  /**
   * Law: piped or redirected input is rg's whole input, however short. Empty input matches nothing
   * (exit 1, no output), never the workspace's files; only an rg with no input and no path searches
   * the workspace. Where DevSpace cannot tell (rg inside a nested script), empty input fails loudly.
   */
  it("treats empty piped input as empty input, never as a search of the workspace", async () => {
    const workspaceId = "ws_rg_empty_stdin";
    await hydrate(workspaceId, [{ path: "src/todo.ts", content: "// TODO: in the workspace\n" }]);

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("TODO one", "nothing", "todo lower", ""), { maxLength: 3 }),
        fc.constantFrom(
          (input: string) => `printf '%s' ${shellQuote(input)} | rg TODO`,
          (input: string) => `printf '%s' ${shellQuote(input)} | { rg TODO; }`,
          (input: string) => `out=$(printf '%s' ${shellQuote(input)} | rg TODO); code=$?; printf '%s' "$out"; exit $code`,
          (input: string) => `echo start; printf '%s' ${shellQuote(input)} | rg -c TODO`,
          (input: string) => `rg TODO <<< ${shellQuote(input)}`,
        ),
        async (lines, form) => {
          const input = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
          const command = form(input);
          const result = await rg(workspaceId, command);
          const hits = lines.filter((line) => line.includes("TODO"));

          expect(result.stdout, command).not.toContain("in the workspace");
          expect(result.exitCode, `${command}\n${result.stderr}`).toBe(hits.length > 0 ? 0 : 1);
        },
      ),
      { numRuns: 30 },
    );

    // A clean tree's diff is empty: the reviewer's case.
    const diffed = await rg(workspaceId, "git diff | rg TODO");
    expect({ stdout: diffed.stdout, exitCode: diffed.exitCode }).toEqual({ stdout: "", exitCode: 1 });

    // No input and no path: the workspace.
    const searched = await rg(workspaceId, "rg TODO");
    expect(searched.stdout).toContain("in the workspace");

    // Where DevSpace cannot see the pipe, empty input is refused rather than searching the workspace.
    const nested = await rg(workspaceId, "printf '' | bash -c 'rg TODO'");
    expect(nested.stdout).not.toContain("in the workspace");
    expect(nested.exitCode).toBe(2);
    expect(nested.stderr).toContain("rg PATTERN .");
  });

  it("reports truncation instead of returning a silently partial result", async () => {
    const workspaceId = "ws_rg_trunc";
    await hydrate(workspaceId, [{ path: "big.txt", content: "hit\n".repeat(250) }]);

    const result = await rg(workspaceId, "rg -c hit .");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("incomplete");
  });
});
