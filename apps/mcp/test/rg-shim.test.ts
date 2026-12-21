import { env } from "cloudflare:workers";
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

  it("reports truncation instead of returning a silently partial result", async () => {
    const workspaceId = "ws_rg_trunc";
    await hydrate(workspaceId, [{ path: "big.txt", content: "hit\n".repeat(250) }]);

    const result = await rg(workspaceId, "rg -c hit .");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("incomplete");
  });
});
