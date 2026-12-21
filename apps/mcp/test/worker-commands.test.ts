import { describe, expect, it } from "vitest";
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

  it("returns null for pipelines, chaining, redirects, or subshells", () => {
    expect(parseStandaloneCommand("gh pr list | head -n 5")).toBeNull();
    expect(parseStandaloneCommand("devspace status && git status")).toBeNull();
    expect(parseStandaloneCommand("devspace status; ls")).toBeNull();
    expect(parseStandaloneCommand("gh issue list > out.txt")).toBeNull();
    expect(parseStandaloneCommand("gh pr comment 1 --body $(cat note.txt)")).toBeNull();
    expect(parseStandaloneCommand("devspace status\nls")).toBeNull();
    expect(parseStandaloneCommand('gh pr create --title "unterminated')).toBeNull();
  });
});
