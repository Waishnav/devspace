import { describe, expect, it } from "vitest";
import { commandWords, machineNeed } from "../src/machine-commands.ts";

describe("machine commands", () => {
  it("finds every command word, and only command words", () => {
    const cases: Array<[string, string[]]> = [
      ["echo x > generated.txt && npm test", ["echo", "npm"]],
      ["sleep 45 && npm test", ["sleep", "npm"]],
      ["cd src && ls | grep a", ["cd", "ls", "grep"]],
      ["FOO=1 BAR=2 node x.js", ["node"]],
      ['grep "npm test" package.json', ["grep"]],
      ["echo 'a && pnpm i'", ["echo"]],
      ['echo "$(pnpm -v)"', ["echo", "pnpm"]],
      ["for f in *.ts; do cat $f; done", ["cat"]],
      ["if [ -f x ]; then npm test; fi", ["[", "npm"]],
      ["(cd a && make)", ["cd", "make"]],
      ["cat < in.txt > out.txt 2>&1", ["cat"]],
      ["git status # npm test", ["git"]],
      ["./scripts/run.sh --fast", ["./scripts/run.sh"]],
    ];

    for (const [command, words] of cases) {
      expect(commandWords(command), command).toEqual(words);
    }
  });

  it("needs a machine exactly when a command word is heavy or missing from the edge shell", () => {
    const needs = ["npm test", "echo x > generated.txt && npm test", "sleep 45 && npm test", "node -e 1", "bash -c 'pnpm i'", "env CI=1 npx vitest", "./scripts/x.sh", "make"];
    const edge = ["git status", "rg foo src", "cat README.md | head -5", "grep -n npm package.json", "echo hi > a.txt", "devspace verify", "gh pr list", "sed -n 1,5p a", "$CMD run"];

    for (const command of needs) {
      expect(machineNeed(command).needed, command).toBe(true);
    }

    for (const command of edge) {
      expect(machineNeed(command).needed, command).toBe(false);
    }
  });
});
