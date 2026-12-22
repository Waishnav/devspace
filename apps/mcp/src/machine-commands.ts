import { HEAVY_BINARY_NAMES } from "@devspace/core";
import { getCommandNames } from "just-bash";

/** Commands WorkspaceDO adds to the edge shell (workspace-do.ts `buildCustomCommands`). */
const EDGE_CUSTOM_COMMANDS = ["git", "rg", "nl", "gh", "devspace"];

/** Shell builtins the edge shell interprets itself. */
const SHELL_BUILTINS = [
  "cd", "export", "unset", "set", "source", ".", "read", "test", "[", "[[", "local", "declare", "typeset",
  "return", "exit", "shift", "eval", "exec", "trap", "wait", "type", "command", "builtin", "let", "readonly",
  "getopts", "pushd", "popd", "dirs", "shopt", "echo", "printf", "true", "false", ":", "break", "continue",
];

/** Reserved words: they introduce or close a construct; the command, if any, follows them. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time", "case", "esac", "in"]);

const HEAVY = new Set(HEAVY_BINARY_NAMES);
const EDGE = new Set([...getCommandNames(), ...EDGE_CUSTOM_COMMANDS, ...SHELL_BUILTINS]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/** Nested scripts (`bash -c`, `eval`) deeper than this are not looked into: decided at run time. */
const MAX_DEPTH = 6;

/** One shell word after quote removal. `dynamic`: part of it is only known at run time (`$X`, `$(...)`). */
export interface Word {
  readonly text: string;
  readonly dynamic: boolean;
}

/**
 * The simple commands of a script, each as its words after quote removal, without leading
 * `NAME=value` assignments, redirections or reserved words. Commands inside `$(...)`, backticks and
 * `<(...)` are simple commands of their own, listed after the command they appear in. Quoting is
 * honoured: operators and words inside quotes are text, never commands.
 */
export function simpleCommands(script: string): Word[][] {
  const commands: Word[][] = [];
  let words: Word[] = [];
  let nested: Word[][] = [];
  let text = "";
  let dynamic = false;
  let inWord = false;
  let quote: "'" | '"' | null = null;
  // `for x in ...`, `case x in ...` and `function name`: words up to the next separator are not commands.
  let skipping = false;

  const endWord = () => {
    if (!inWord) {
      return;
    }

    const word: Word = { text, dynamic };
    text = "";
    dynamic = false;
    inWord = false;

    if (skipping) {
      return;
    }

    if (words.length === 0) {
      if (!word.dynamic && (word.text === "for" || word.text === "case" || word.text === "select" || word.text === "function")) {
        skipping = true;

        return;
      }

      if ((!word.dynamic && KEYWORDS.has(word.text)) || ASSIGNMENT.test(word.text)) {
        return;
      }
    }

    words.push(word);
  };

  const endCommand = () => {
    endWord();

    if (words.length > 0) {
      commands.push(words);
    }

    commands.push(...nested);
    words = [];
    nested = [];
    skipping = false;
  };

  /** `$(...)`, backticks, `<(...)`: scanned on their own; the word they are part of is dynamic. */
  const substitute = (inner: string) => {
    nested.push(...simpleCommands(inner));
    dynamic = true;
    inWord = true;
  };

  for (let index = 0; index < script.length; index += 1) {
    const ch = script[index] ?? "";
    const next = script[index + 1] ?? "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        text += ch;
      }

      continue;
    }

    if (ch === "\\") {
      // A backslash-newline joins lines; any other escaped character is text.
      if (next !== "\n") {
        text += next;
        inWord = true;
      }

      index += 1;
      continue;
    }

    if (ch === "$" && next === "(" && script[index + 2] === "(") {
      // Arithmetic: no command inside.
      const close = findClosingParen(script, index + 2);
      index = close === -1 ? script.length : close + (script[close + 1] === ")" ? 1 : 0);
      dynamic = true;
      inWord = true;
      continue;
    }

    if (ch === "$" && next === "(") {
      const close = findClosingParen(script, index + 2);
      substitute(script.slice(index + 2, close === -1 ? script.length : close));
      index = close === -1 ? script.length : close;
      continue;
    }

    if (ch === "`") {
      const close = script.indexOf("`", index + 1);
      substitute(script.slice(index + 1, close === -1 ? script.length : close));
      index = close === -1 ? script.length : close;
      continue;
    }

    if (ch === "$" && /[A-Za-z0-9_{@*#?$!-]/.test(next)) {
      text += ch;
      dynamic = true;
      inWord = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        text += ch;
      }

      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }

    if (ch === "#" && !inWord) {
      const newline = script.indexOf("\n", index);
      index = newline === -1 ? script.length : newline - 1;
      continue;
    }

    if ((ch === "<" || ch === ">") && next === "(") {
      endWord();
      const close = findClosingParen(script, index + 2);
      nested.push(...simpleCommands(script.slice(index + 2, close === -1 ? script.length : close)));
      index = close === -1 ? script.length : close;
      continue;
    }

    if (ch === "<" || ch === ">") {
      // `2>&1`: the descriptor number belongs to the redirection, not to the command's words.
      if (inWord && !dynamic && /^\d+$/.test(text)) {
        text = "";
        inWord = false;
      }

      endWord();
      index = skipRedirectTarget(script, index);
      continue;
    }

    if (ch === "(" && next === ")" && words.length === 0 && inWord) {
      // `name() { ... }` defines a function; its name is not a command run here.
      text = "";
      inWord = false;
      index += 1;
      continue;
    }

    if (ch === "|" || ch === "&" || ch === ";" || ch === "\n" || ch === "(" || ch === ")") {
      endCommand();
      continue;
    }

    if (/\s/.test(ch)) {
      endWord();
      continue;
    }

    text += ch;
    inWord = true;
  }

  endCommand();

  return commands;
}

/** The word in command position of every simple command (see `simpleCommands`). */
export function commandWords(script: string): string[] {
  return simpleCommands(script).map((words) => words[0]?.text ?? "");
}

function findClosingParen(text: string, from: number): number {
  let depth = 1;
  let quote: string | null = null;

  for (let index = from; index < text.length; index += 1) {
    const ch = text[index];

    if (quote) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\") {
      index += 1;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

/** Returns the index of the last character of a redirection operator and its target word. */
function skipRedirectTarget(text: string, at: number): number {
  let index = at;

  while (text[index + 1] === ">" || text[index + 1] === "<" || text[index + 1] === "&" || text[index + 1] === "|") {
    index += 1;
  }

  while (/\s/.test(text[index + 1] ?? "") && text[index + 1] !== "\n") {
    index += 1;
  }

  let quote: string | null = null;

  while (index + 1 < text.length) {
    const ch = text[index + 1] ?? "";

    if (quote) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/[\s|&;()<>]/.test(ch)) {
      break;
    }

    index += 1;
  }

  return index;
}

/** A command a simple command runs: its name, or `null` when only run time can tell (`$CMD`, `bash script.sh`). */
type Run = { readonly name: string } | null;

/** Options that take a value, per wrapper; any other `-x` is a flag on its own. */
const OPTION_VALUES = new Map<string, ReadonlySet<string>>([
  ["env", new Set(["-u", "--unset", "-C", "--chdir"])],
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["xargs", new Set(["-I", "-a", "-d", "-E", "-L", "-n", "-P", "-s", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--eof", "--replace"])],
  ["sudo", new Set(["-u", "-g", "-C", "-h", "-p", "-U", "-T", "-r", "-t", "-D", "--user", "--group", "--host", "--prompt", "--other-user"])],
  ["exec", new Set(["-a"])],
  ["time", new Set(["-o", "-f", "--output", "--format"])],
  ["bash", new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"])],
]);

const NO_VALUES: ReadonlySet<string> = new Set();

function optionValues(name: string): ReadonlySet<string> {
  return OPTION_VALUES.get(name) ?? NO_VALUES;
}

const SHELLS = new Set(["bash", "sh", "dash", "zsh", "ksh"]);

/** Index of the first word after `name`'s options (from `from`), honouring `--` and options that take a value. */
function skipOptions(words: ReadonlyArray<Word>, from: number, values: ReadonlySet<string>): number {
  let index = from;

  while (index < words.length) {
    const text = words[index]?.text ?? "";

    if (text === "--") {
      return index + 1;
    }

    if (!text.startsWith("-") || text === "-") {
      return index;
    }

    // `--opt=value` and `-Ivalue` carry their value; `--opt value` and `-I value` do not.
    index += values.has(text) ? 2 : 1;
  }

  return index;
}

/** The commands one simple command runs: its own name, and through wrappers the command it wraps. */
function runsOf(words: ReadonlyArray<Word>, depth: number): Run[] {
  const first = words[0];

  if (!first) {
    return [];
  }

  if (first.dynamic || depth > MAX_DEPTH) {
    return [null];
  }

  const name = first.text;
  const own: Run = { name };
  const wrapped = (from: number) => runsOf(words.slice(from), depth + 1);

  switch (name) {
    case "env": {
      let index = 1;

      while (index < words.length) {
        const text = words[index]?.text ?? "";

        if (text === "-S" || text === "--split-string") {
          return [own, ...scriptRuns(words[index + 1], depth)];
        }

        if (text.startsWith("-S") || text.startsWith("--split-string=")) {
          return [own, ...scriptRuns({ text: text.replace(/^(-S|--split-string=)/, ""), dynamic: words[index]?.dynamic ?? false }, depth)];
        }

        const after = skipOptions(words, index, optionValues("env"));

        if (after !== index) {
          index = after;
          continue;
        }

        if (ASSIGNMENT.test(text)) {
          index += 1;
          continue;
        }

        break;
      }

      return [own, ...wrapped(index)];
    }

    case "timeout": {
      // Options, then the duration, then the command.
      return [own, ...wrapped(skipOptions(words, 1, optionValues("timeout")) + 1)];
    }

    case "time":
    case "nohup":
    case "nice":
    case "sudo":
    case "exec":
      return [own, ...wrapped(skipOptions(words, 1, optionValues(name)))];

    case "xargs": {
      // With no command, xargs runs echo.
      return [own, ...wrapped(skipOptions(words, 1, optionValues("xargs")))];
    }

    case "command":
    case "builtin": {
      // `command -v node` looks a name up; it runs nothing.
      if (words.slice(1).some((word) => word.text === "-v" || word.text === "-V")) {
        return [own];
      }

      return [own, ...wrapped(skipOptions(words, 1, NO_VALUES))];
    }

    case "eval":
      return [own, ...scriptRuns({ text: words.slice(1).map((word) => word.text).join(" "), dynamic: words.slice(1).some((word) => word.dynamic) }, depth)];

    case "source":
    case ".":
      // Runs a script file: only run time can tell what is in it.
      return [own, null];

    case "find": {
      const runs: Run[] = [own];

      for (let index = 1; index < words.length; index += 1) {
        if (["-exec", "-execdir", "-ok", "-okdir"].includes(words[index]?.text ?? "")) {
          const end = words.findIndex((word, at) => at > index && (word.text === ";" || word.text === "+"));
          runs.push(...runsOf(words.slice(index + 1, end === -1 ? words.length : end), depth + 1));
        }
      }

      return runs;
    }
  }

  if (SHELLS.has(name)) {
    for (let index = 1; index < words.length; ) {
      const text = words[index]?.text ?? "";

      // `-c`, or combined short flags that include it (`-ec`, `-lc`).
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(text)) {
        return [own, ...scriptRuns(words.slice(index + 1).find((word) => !word.text.startsWith("-")), depth)];
      }

      if (!text.startsWith("-") && !text.startsWith("+")) {
        break;
      }

      index += optionValues("bash").has(text) ? 2 : 1;
    }

    // `bash script.sh`, or a script read from stdin: only run time can tell.
    return [own, null];
  }

  return [own];
}

function scriptRuns(script: Word | undefined, depth: number): Run[] {
  if (!script) {
    return [];
  }

  if (script.dynamic) {
    return [null];
  }

  return simpleCommands(script.text).flatMap((words) => runsOf(words, depth + 1));
}

/**
 * - `needed`: a command it runs, directly or through a wrapper, needs a machine; `binary` is that
 *   command's name as written (caller text: pass it through `toLabel` before any telemetry).
 * - not needed, `dynamic`: some command is only named at run time (`$CMD`, `bash script.sh`, `source`),
 *   so the edge cannot know in advance whether it can run it.
 */
export type MachineNeed =
  | { readonly needed: false; readonly dynamic: boolean }
  | { readonly needed: true; readonly binary: string };

/**
 * DevSpace's one definition of "this command needs a machine", used by routing and telemetry: it
 * runs a redirected heavy binary (`npm`, `pnpm`, ...) or a command the edge shell does not have
 * (`node`, `./scripts/x.sh`), directly or behind `env`, `timeout`, `time`, `nohup`, `xargs`,
 * `bash -c`, `sh -c`, `eval` or `find -exec`. Only words in command position count: quoted text
 * and arguments never do. Deciding before anything runs matters: running a command on the edge and
 * then again in the Codespace would repeat its other side effects (`echo x >> f && npm test`).
 */
export function machineNeed(command: string): MachineNeed {
  let dynamic = false;

  for (const words of simpleCommands(command)) {
    for (const run of runsOf(words, 0)) {
      if (run === null) {
        dynamic = true;
      } else if (HEAVY.has(run.name) || !EDGE.has(run.name)) {
        return { needed: true, binary: run.name };
      }
    }
  }

  return { needed: false, dynamic };
}
