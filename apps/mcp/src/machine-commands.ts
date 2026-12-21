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
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time", "case", "esac", "function"]);

const HEAVY = new Set(HEAVY_BINARY_NAMES);
const EDGE = new Set([...getCommandNames(), ...EDGE_CUSTOM_COMMANDS, ...SHELL_BUILTINS]);

/** Commands whose arguments are themselves a command. */
const WRAPPERS = new Set(["bash", "sh", "env", "xargs", "timeout", "time", "nice", "nohup", "sudo", "exec", "command"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * The words in command position: the first word of every simple command, after `|`, `||`, `&&`,
 * `;`, `&`, newlines, `(`, `$(`, backticks and reserved words, skipping `NAME=value` prefixes.
 * Quoting is honoured, so operators inside quotes are text, except `$(` and backticks, which
 * still substitute inside double quotes. Errs towards finding more command words, never fewer.
 */
export function commandWords(command: string): string[] {
  const words: string[] = [];
  let atStart = true;
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  // `for x in ...` and `case x in ...`: the words up to the next separator are not commands.
  let skipUntilSeparator = false;

  const endWord = () => {
    if (!inWord) {
      return;
    }

    const word = current;
    current = "";
    inWord = false;

    if (skipUntilSeparator) {
      return;
    }

    if (atStart) {
      if (word === "for" || word === "case" || word === "select") {
        skipUntilSeparator = true;

        return;
      }

      if (KEYWORDS.has(word) || ASSIGNMENT.test(word)) {
        return;
      }

      words.push(word);
      atStart = false;
    }
  };

  const separator = () => {
    endWord();
    atStart = true;
    skipUntilSeparator = false;
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? "";
    const next = command[index + 1] ?? "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }

      continue;
    }

    if (ch === "\\") {
      current += next;
      inWord = true;
      index += 1;
      continue;
    }

    // Command substitution starts a new command, even inside double quotes.
    if ((ch === "$" && next === "(") || ch === "`") {
      if (ch === "$") {
        index += 1;
      }

      if (quote === '"') {
        // The substituted command is scanned on its own; the quoted word continues after it.
        const close = ch === "`" ? command.indexOf("`", index + 1) : findClosingParen(command, index + 1);
        const inner = command.slice(index + 1, close === -1 ? command.length : close);
        words.push(...commandWords(inner));
        index = close === -1 ? command.length : close;
        continue;
      }

      separator();
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }

      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }

    if (ch === "#" && !inWord) {
      // A comment runs to the end of the line.
      const newline = command.indexOf("\n", index);
      index = newline === -1 ? command.length : newline - 1;
      continue;
    }

    if (ch === "|" || ch === "&" || ch === ";" || ch === "\n" || ch === "(" || ch === ")" || ch === "`") {
      separator();
      continue;
    }

    if (ch === "<" || ch === ">") {
      // A redirection: its target is not a command word.
      endWord();
      index = skipRedirectTarget(command, index);
      continue;
    }

    if (/\s/.test(ch)) {
      endWord();
      continue;
    }

    current += ch;
    inWord = true;
  }

  endWord();

  return words;
}

function findClosingParen(text: string, from: number): number {
  let depth = 1;

  for (let index = from; index < text.length; index += 1) {
    if (text[index] === "(") {
      depth += 1;
    } else if (text[index] === ")") {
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

export type MachineNeed =
  | { readonly needed: false }
  | { readonly needed: true; readonly binary: string };

/**
 * Decides, before anything runs, whether a bash command needs a real machine: it names a
 * redirected heavy binary (`npm`, `pnpm`, ...) or a command the edge shell does not have
 * (`node`, `./scripts/x.sh`). Deciding first matters: running the command on the edge and
 * re-running it in the Codespace when it hits a missing binary would run its other side
 * effects twice (`echo x >> f && npm test`).
 *
 * Commands named at run time (`$CMD`, `$(which pnpm)`) cannot be seen; they run on the edge and
 * fail there as they would in `ci` mode.
 */
export function machineNeed(command: string): MachineNeed {
  const words = commandWords(command);

  for (const word of words) {
    // `$CMD args`: decided at run time.
    if (word.startsWith("$")) {
      continue;
    }

    if (HEAVY.has(word) || !EDGE.has(word)) {
      return { needed: true, binary: word };
    }
  }

  // `bash -c 'npm test'`, `xargs pnpm`, `env CI=1 npm test`: a wrapper hides the real command.
  if (words.some((word) => WRAPPERS.has(word))) {
    for (const token of command.split(/[\s'"();|&]+/)) {
      if (HEAVY.has(token)) {
        return { needed: true, binary: token };
      }
    }
  }

  return { needed: false };
}
