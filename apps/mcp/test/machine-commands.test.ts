import fc from "fast-check";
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
      ["echo $(date) done", ["echo", "date"]],
      ["./scripts/run.sh --fast", ["./scripts/run.sh"]],
    ];

    for (const [command, words] of cases) {
      expect(commandWords(command), command).toEqual(words);
    }
  });

  it("needs a machine exactly when a command word is heavy or missing from the edge shell", () => {
    const needs = [
      "npm test", "echo x > generated.txt && npm test", "sleep 45 && npm test", "node -e 1", "bash -c 'pnpm i'", "env CI=1 npx vitest", "./scripts/x.sh", "make",
      // Wrappers hide the real command; they are looked through.
      "env NODE_ENV=test node script.mjs", `bash -c 'node -e "1+1"'`, "timeout 30 ./scripts/test.sh", "time node x.js", "nohup node server.js &",
      "ls src | xargs -n1 node", "sh -ec 'cd src && cargo build'", "env -u FOO -i PATH=/bin python3 x.py", "timeout -s KILL 5 make", "find . -name '*.ts' -exec node {} \\;",
      `eval "npm test"`, "echo $(node -v)", 'echo "v=$(node -v)"',
    ];

    const edge = [
      "git status", "rg foo src", "cat README.md | head -5", "grep -n npm package.json", "echo hi > a.txt", "devspace verify", "gh pr list", "sed -n 1,5p a", "$CMD run",
      // Quoted or argument text is never a command.
      "bash -c 'echo go'", "echo 'go build'", 'grep -r "node " src', "env FOO='node x' ls", "timeout 5 cat a", "xargs echo < list.txt", "command -v node",
      "echo $(date) done", "cat a 2>&1 | head", "find . -name '*.ts'", "f() { ls; }; f2=1",
    ];

    for (const command of needs) {
      expect(machineNeed(command).needed, command).toBe(true);
    }

    for (const command of edge) {
      expect(machineNeed(command).needed, command).toBe(false);
    }
  });
});

describe("machine need through wrappers", () => {
  it("decides by command position only, at any depth of bash -c / sh -c / env / timeout / xargs nesting", () => {
    const wrappers = [
      (inner: string) => `bash -c '${inner.replaceAll("'", "'\\''")}'`,
      (inner: string) => `sh -c "${inner.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`,
      (inner: string) => `env CI=1 ${inner}`,
      (inner: string) => `timeout 30 ${inner}`,
      (inner: string) => `time ${inner}`,
    ];

    fc.assert(
      fc.property(
        fc.constantFrom("node x.js", "pnpm test", "./run.sh", "cargo build", "echo go", "cat package.json", "grep node a", "ls"),
        fc.array(fc.integer({ min: 0, max: wrappers.length - 1 }), { maxLength: 3 }),
        (inner, layers) => {
          // `timeout`, `time` and `env` wrap a simple command only; bash -c wraps any script.
          const command = layers.reduce<string>((script, layer) => (wrappers[layer] ?? ((x: string) => x))(script), inner);
          const expected = ["node x.js", "pnpm test", "./run.sh", "cargo build"].includes(inner);
          expect(machineNeed(command).needed, command).toBe(expected);
        },
      ),
    );
  });
});
