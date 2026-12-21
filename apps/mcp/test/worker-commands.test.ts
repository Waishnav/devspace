import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { verifyCommandRefusal, parseVerifyArgs } from "../src/verify-args.ts";
import { parseStandaloneCommand } from "../src/worker-commands.ts";

describe("parseStandaloneCommand", () => {
  it("parses simple commands with single and double quotes", () => {
    expect(parseStandaloneCommand("devspace verify typecheck --wait 20")).toEqual([
      "devspace",
      "verify",
      "typecheck",
      "--wait",
      "20",
    ]);

    expect(parseStandaloneCommand('gh pr create --title "Add cost guardrails" -b \'No polling in DO\'')).toEqual([
      "gh",
      "pr",
      "create",
      "--title",
      "Add cost guardrails",
      "-b",
      "No polling in DO",
    ]);
  });

  it("returns null for pipelines, chaining, redirects, or substitutions outside quotes", () => {
    expect(parseStandaloneCommand("gh pr list | head -n 5")).toBeNull();
    expect(parseStandaloneCommand("devspace status && git status")).toBeNull();
    expect(parseStandaloneCommand("devspace status; ls")).toBeNull();
    expect(parseStandaloneCommand("gh issue list > out.txt")).toBeNull();
    expect(parseStandaloneCommand("gh pr comment 1 --body $(cat note.txt)")).toBeNull();
    expect(parseStandaloneCommand('gh pr comment 1 --body "$(cat note.txt)"')).toBeNull();
    expect(parseStandaloneCommand("devspace status\nls")).toBeNull();
    expect(parseStandaloneCommand('gh pr create --title "unterminated')).toBeNull();
  });

  it("any quoted --cmd survives as one argument, shell operators included", () => {
    // Non-blank text a double-quoted string keeps literally (no ", \, $ or backtick).
    const literal = fc.string({ unit: fc.constantFrom(..."abz09 -_./:=&|;<>()*!'\n\t"), minLength: 1, maxLength: 40 }).filter((command) => command.trim().length > 0);

    fc.assert(
      fc.property(literal, (command) => {
        const tokens = parseStandaloneCommand(`devspace verify --cmd "${command}"`);

        expect(tokens).not.toBeNull();
        expect(parseVerifyArgs((tokens ?? []).slice(2))).toMatchObject({ kind: "run", command });
      }),
    );
  });
});

describe("devspace verify arguments", () => {
  it("--cmd is refused exactly when the workflow lacks a command input or the repository disallows it", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (hasDevspaceWorkflow, supportsVerifyCommand, allow) => {
        const refusal = verifyCommandRefusal({ hasDevspaceWorkflow, supportsVerifyCommand }, allow, "acme/app");

        expect(refusal === null).toBe(hasDevspaceWorkflow && supportsVerifyCommand && allow);
      }),
    );
  });

  it("parses each form and rejects malformed ones", () => {
    expect(parseVerifyArgs([])).toEqual({ kind: "run", target: "all", command: undefined, waitSeconds: 25 });
    expect(parseVerifyArgs(["test", "--wait", "99"])).toMatchObject({ kind: "run", target: "test", waitSeconds: 25 });
    expect(parseVerifyArgs(["--resume", "123"])).toEqual({ kind: "resume", runId: "123", waitSeconds: 25 });
    expect(parseVerifyArgs(["--cmd", ""]).kind).toBe("invalid");
    expect(parseVerifyArgs(["--cmd"]).kind).toBe("invalid");
    expect(parseVerifyArgs(["test", "--cmd", "npm test"]).kind).toBe("invalid");
    expect(parseVerifyArgs(["--resume", "1", "test"]).kind).toBe("invalid");
    expect(parseVerifyArgs(["--bogus"]).kind).toBe("invalid");
    expect(parseVerifyArgs(["--wait", "soon"]).kind).toBe("invalid");
  });
});
