import type { CommandNode, ScriptNode, SimpleCommandNode, StatementNode, TransformPlugin, WordNode } from "just-bash";

/**
 * just-bash gives a command the same context whether its stdin is an empty pipe or no pipe at all
 * (`printf '' | rg x` and `rg x` both see `stdin: ""`, checked against just-bash 3.6), so the rg
 * shim cannot tell "search this empty input" from "search the workspace". The script's syntax can:
 * before it runs, every `rg` the parser sees is given `DEVSPACE_RG_STDIN=pipe` (its stdin comes
 * from a pipe or a redirection, its own or an enclosing command's) or `=none`. An `rg` the parser
 * cannot see (inside `bash -c '...'`, `eval`, or a function body, whose caller decides its stdin)
 * carries no mark, and the shim refuses empty input there rather than guess.
 */
export const RG_STDIN_VARIABLE = "DEVSPACE_RG_STDIN";

export type RgStdin = "pipe" | "none" | "unknown";

const STDIN_OPERATORS: ReadonlySet<string> = new Set(["<", "<<", "<<-", "<<<", "<&", "<>"]);

/** What an rg invocation's environment says about its stdin. */
export function rgStdinOf(env: ReadonlyMap<string, string>): RgStdin {
  const mark = env.get(RG_STDIN_VARIABLE);

  return mark === "pipe" || mark === "none" ? mark : "unknown";
}

/**
 * A just-bash transform plugin that marks every visible `rg` of one edge command before it runs.
 * just-bash applies it to the parsed script, so the command line is never rewritten as text. It
 * acts once: just-bash runs the plugins again for a script nested in `bash -c` or `eval`, where an
 * `rg` cannot know its enclosing command's stdin, and that one must stay unmarked.
 */
export function rgStdinPlugin(): TransformPlugin {
  let applied = false;

  return {
    name: "devspace-rg-stdin",
    transform: ({ ast }) => {
      if (!applied) {
        applied = true;
        visitScript(ast, false);
      }

      return { ast };
    },
  };
}

type RedirectionNode = SimpleCommandNode["redirections"][number];

type WordPart = WordNode["parts"][number];

function isRg(node: SimpleCommandNode): boolean {
  const parts = node.name?.parts ?? [];

  return parts.length === 1 && parts[0]?.type === "Literal" && parts[0].value === "rg";
}

function takesStdin(redirections: ReadonlyArray<RedirectionNode>): boolean {
  return redirections.some((redirection) => STDIN_OPERATORS.has(redirection.operator) && (redirection.fd === null || redirection.fd === 0));
}

/** Marks every visible rg in `script`; `piped` says whether its stdin already comes from a pipe or a redirection. */
function visitScript(script: ScriptNode, piped: boolean): void {
  visitStatements(script.statements, piped);
}

function visitStatements(statements: ReadonlyArray<StatementNode>, piped: boolean): void {
  for (const statement of statements) {
    for (const pipeline of statement.pipelines) {
      for (const [index, command] of pipeline.commands.entries()) {
        visitCommand(command, piped || index > 0);
      }
    }
  }
}

function visitCommand(command: CommandNode, piped: boolean): void {
  const stdin = piped || takesStdin(command.redirections);

  for (const redirection of command.redirections) {
    if (redirection.target.type === "Word") {
      visitWord(redirection.target, stdin);
    }
  }

  switch (command.type) {
    case "SimpleCommand":
      // `$(...)` may sit in an argument or an assignment.
      for (const assignment of command.assignments) {
        for (const word of [assignment.value, ...(assignment.array ?? [])]) {
          if (word) {
            visitWord(word, stdin);
          }
        }
      }

      for (const word of command.args) {
        visitWord(word, stdin);
      }

      if (isRg(command)) {
        command.assignments.push({
          type: "Assignment",
          name: RG_STDIN_VARIABLE,
          value: { type: "Word", parts: [{ type: "Literal", value: stdin ? "pipe" : "none" }] },
          append: false,
          array: null,
        });
      }

      return;
    case "If":
      for (const clause of command.clauses) {
        visitStatements(clause.condition, stdin);
        visitStatements(clause.body, stdin);
      }

      visitStatements(command.elseBody ?? [], stdin);

      return;
    case "For":
      for (const word of command.words ?? []) {
        visitWord(word, stdin);
      }

      visitStatements(command.body, stdin);

      return;
    case "While":
    case "Until":
      visitStatements(command.condition, stdin);
      visitStatements(command.body, stdin);

      return;
    case "Case":
      visitWord(command.word, stdin);

      for (const item of command.items) {
        visitStatements(item.body, stdin);
      }

      return;
    case "CStyleFor":
    case "Subshell":
    case "Group":
      visitStatements(command.body, stdin);

      return;
    case "ArithmeticCommand":
    case "ConditionalCommand":
      return;
    case "FunctionDef":
      // A function body's stdin is its caller's, decided where it is called: left unmarked.
      return;
  }
}

function visitWord(word: WordNode, piped: boolean): void {
  for (const part of word.parts) {
    visitPart(part, piped);
  }
}

function visitPart(part: WordPart, piped: boolean): void {
  switch (part.type) {
    case "DoubleQuoted":
      for (const inner of part.parts) {
        visitPart(inner, piped);
      }

      return;
    case "CommandSubstitution":
    case "ProcessSubstitution":
      visitScript(part.body, piped);

      return;
    case "BraceExpansion":
      for (const item of part.items) {
        if (item.type === "Word") {
          visitWord(item.word, piped);
        }
      }

      return;
    default:
      return;
  }
}
