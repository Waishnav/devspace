import { HEAVY_BINARY_NAMES } from "@devspace/core";
import { BashTransformPipeline, CommandCollectorPlugin, getCommandNames } from "just-bash";

/** Commands WorkspaceDO adds to the edge shell (workspace-do.ts `buildCustomCommands`). */
const EDGE_CUSTOM_COMMANDS = ["git", "rg", "nl", "gh", "devspace"];

/** Shell builtins and keywords the collector reports as command names. */
const SHELL_BUILTINS = [
  "cd", "export", "unset", "set", "source", ".", "read", "test", "[", "[[", "local", "declare", "typeset",
  "return", "exit", "shift", "eval", "exec", "trap", "wait", "type", "command", "builtin", "let", "readonly",
  "getopts", "pushd", "popd", "dirs", "shopt", "echo", "printf", "true", "false", ":", "break", "continue",
];

const HEAVY = new Set(HEAVY_BINARY_NAMES);
const EDGE = new Set([...getCommandNames(), ...EDGE_CUSTOM_COMMANDS, ...SHELL_BUILTINS]);

/** Commands whose arguments are themselves a command the collector does not look into. */
const WRAPPERS = new Set(["bash", "sh", "env", "xargs", "timeout", "time", "nice", "nohup", "sudo"]);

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
 * Commands named at run time (`$(which pnpm)`) cannot be seen here; they run on the edge and
 * fail there as they would in `ci` mode.
 */
export function machineNeed(command: string): MachineNeed {
  let names: ReadonlyArray<string>;

  try {
    names = new BashTransformPipeline().use(new CommandCollectorPlugin()).transform(command).metadata.commands;
  } catch {
    // The edge shell could not parse it either; it reports the syntax error itself.
    return { needed: false };
  }

  for (const name of names) {
    if (HEAVY.has(name) || !EDGE.has(name)) {
      return { needed: true, binary: name };
    }
  }

  // `bash -c 'npm test'`, `xargs pnpm`, `env CI=1 npm test`: a wrapper hides the real command.
  if (names.some((name) => WRAPPERS.has(name))) {
    for (const word of command.split(/[\s'"()]+/)) {
      if (HEAVY.has(word)) {
        return { needed: true, binary: word };
      }
    }
  }

  return { needed: false };
}
