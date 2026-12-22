/**
 * The workspace `rg`: a ripgrep-compatible subset served by the VFS grep.
 *
 * Every flag it accepts produces the output real ripgrep would (`-n --no-heading`
 * style, files sorted by path). Every flag or combination it cannot serve exactly
 * is refused with exit code 2 and a message naming it: a silently different
 * answer is worse than a refusal, because the model trusts the output.
 *
 * Known differences from ripgrep, by design of the VFS:
 * - Patterns are JavaScript regular expressions, not Rust ones; ASCII classes and
 *   common syntax agree, Unicode-aware classes (`\w`, `\b` on non-ASCII) do not.
 * - With -o and overlapping alternatives, matches are leftmost-first (`fo+|-foo`
 *   on `x-foo-` gives `-foo`); ripgrep's engine sometimes reports a later start.
 * - `.gitignore` rules are not applied (the workspace holds tracked files only).
 *   Hidden files and directories are skipped unless `--hidden`, like ripgrep.
 * - An rg inside `bash -c`, `eval` or a function, given empty input, is refused:
 *   there DevSpace cannot see whether its stdin was piped (rg-stdin.ts), and
 *   searching the workspace instead would answer a different question.
 */

import type { RgStdin } from "./rg-stdin.ts";

export interface RgGrepMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly context?: ReadonlyArray<{ readonly line: number; readonly text: string; readonly isMatch: boolean }>;
}

export interface RgGrepOptions {
  readonly regex: true;
  readonly ignoreCase: boolean;
  readonly context: number;
  readonly limit: number;
  readonly include?: string;
  readonly exclude: string[];
}

/** The slice of the workspace filesystem the shim needs. Paths are absolute. */
export interface RgWorkspace {
  readonly kind: (path: string) => Promise<"file" | "dir" | null>;
  readonly grep: (pattern: string, path: string, options: RgGrepOptions) => Promise<ReadonlyArray<RgGrepMatch>>;
  readonly find: (
    directory: string,
    pattern: string,
    exclude: string[],
    limit: number,
  ) => Promise<ReadonlyArray<{ readonly path: string; readonly type: "file" | "dir" }>>;
}

export interface RgInvocation {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  /** Piped input; searched instead of the workspace when no path is given. */
  readonly stdin: string;
  /**
   * Whether stdin is a pipe or redirection (`pipe`), not one (`none`), or cannot be told (`unknown`,
   * see rg-stdin.ts). Empty piped input is empty input: it matches nothing.
   */
  readonly stdinSource: RgStdin;
  readonly maxMatches: number;
}

export interface RgResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  /** Set when the call was refused as unsupported: a short label such as `rg -U`, never the arguments. */
  readonly unsupported?: string;
}

/** ripgrep's own definitions (`rg --type-list`) for the types agents use. */
const RG_TYPES = new Map<string, ReadonlyArray<string>>([
  ["ts", ["*.cts", "*.mts", "*.ts", "*.tsx"]],
  ["js", ["*.cjs", "*.js", "*.jsx", "*.mjs", "*.vue"]],
  ["py", ["*.py", "*.pyi"]],
  ["rust", ["*.rs"]],
  ["go", ["*.go"]],
  ["md", ["*.markdown", "*.md", "*.mdown", "*.mdwn", "*.mdx", "*.mkd", "*.mkdn"]],
  ["markdown", ["*.markdown", "*.md", "*.mdown", "*.mdwn", "*.mdx", "*.mkd", "*.mkdn"]],
  ["json", ["*.json", "*.sarif", "composer.lock"]],
  ["css", ["*.css", "*.scss"]],
  ["html", ["*.ejs", "*.htm", "*.html"]],
  ["yaml", ["*.yaml", "*.yml"]],
  ["toml", ["*.toml", "Cargo.lock"]],
  ["sql", ["*.psql", "*.sql"]],
  ["java", ["*.java", "*.jsp", "*.jspx", "*.properties"]],
  ["vue", ["*.vue"]],
]);

const HIDDEN_GLOB = "{.*,**/.*}";
const ALWAYS_EXCLUDED = [".git", "**/.git"];

/** Entries (files and directories) one metadata listing may return; far above a hydrated workspace. */
const FIND_LIMIT = 10_000;

const NO_FILES_SEARCHED =
  "rg: No files were searched, which means ripgrep probably applied a filter you didn't expect.\nRunning with --debug will show why files are being skipped.";

type OutputMode = "lines" | "only-matching" | "files" | "count" | "quiet";

interface RgQuery {
  readonly patterns: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<string>;
  readonly listFiles: boolean;
  readonly mode: OutputMode;
  readonly ignoreCase: boolean;
  readonly fixedStrings: boolean;
  readonly wordRegexp: boolean;
  readonly invert: boolean;
  readonly lineNumbers: boolean;
  readonly hidden: boolean;
  readonly before: number;
  readonly after: number;
  readonly maxCount: number | undefined;
  readonly include: string | undefined;
  readonly exclude: ReadonlyArray<string>;
}

/** A refused invocation. `unsupported` labels a form the shim cannot serve, as opposed to a malformed one. */
class RgUsageError extends Error {
  constructor(
    message: string,
    readonly unsupported?: string,
  ) {
    super(message);
  }
}

const BOOL_SHORT = new Map([
  ["i", "--ignore-case"],
  ["l", "--files-with-matches"],
  ["F", "--fixed-strings"],
  ["n", "--line-number"],
  ["N", "--no-line-number"],
  ["o", "--only-matching"],
  ["v", "--invert-match"],
  ["q", "--quiet"],
  ["c", "--count"],
  ["w", "--word-regexp"],
  [".", "--hidden"],
]);

const VALUE_SHORT = new Map([
  ["A", "--after-context"],
  ["B", "--before-context"],
  ["C", "--context"],
  ["e", "--regexp"],
  ["g", "--glob"],
  ["m", "--max-count"],
  ["t", "--type"],
]);

const BOOL_LONG = new Set([
  "--ignore-case",
  "--files-with-matches",
  "--fixed-strings",
  "--line-number",
  "--no-line-number",
  "--no-heading",
  "--only-matching",
  "--invert-match",
  "--quiet",
  "--count",
  "--word-regexp",
  "--hidden",
  "--files",
]);

const VALUE_LONG = new Set(VALUE_SHORT.values());

/**
 * Real ripgrep flags the shim does not implement. Telemetry names a refused flag
 * only when it is one of these; any other text typed as a flag is `rg <unknown flag>`.
 */
const KNOWN_UNSUPPORTED_FLAGS = new Set([
  ...["-U", "-P", "-S", "-s", "-L", "-H", "-I", "-z", "-u", "-a", "-x", "-r", "-b", "-T", "-E", "-f", "-0", "-j", "-M", "-p", "-h", "-V"],
  ...["--multiline", "--multiline-dotall", "--pcre2", "--engine", "--smart-case", "--case-sensitive", "--follow"],
  ...["--with-filename", "--no-filename", "--null", "--null-data", "--unrestricted", "--text", "--binary", "--line-regexp"],
  ...["--replace", "--passthru", "--type-not", "--type-add", "--type-clear", "--type-list", "--iglob", "--glob-case-insensitive"],
  ...["--no-ignore", "--no-ignore-vcs", "--no-ignore-dot", "--no-ignore-parent", "--ignore-file", "--no-config", "--one-file-system"],
  ...["--json", "--vimgrep", "--stats", "--trim", "--sort", "--sortr", "--max-depth", "--max-filesize", "--max-columns"],
  ...["--heading", "--column", "--byte-offset", "--context-separator", "--field-match-separator", "--files-without-match"],
  ...["--count-matches", "--include-zero", "--encoding", "--file", "--threads", "--color", "--colors", "--pretty", "--crlf"],
  ...["--search-zip", "--no-messages", "--no-unicode", "--line-buffered", "--block-buffered", "--debug", "--version", "--help"],
]);

function refuse(flag: string): never {
  throw new RgUsageError(
    `rg: ${flag} is not supported by the workspace rg. Supported: -i -F -w -v -n -N -o -l -c -q -A/-B/-C <n> -e <pattern> -m <n> -g <glob> -t <type> --hidden --files.`,
    KNOWN_UNSUPPORTED_FLAGS.has(flag) ? `rg ${flag}` : "rg <unknown flag>",
  );
}

function parseCount(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new RgUsageError(`rg: ${flag} expects a non-negative number, got '${value}'.`);
  }

  return Number(value);
}

/** Splits argv into (flag, value) pairs and positionals, the way ripgrep's parser does. */
function tokenize(args: ReadonlyArray<string>) {
  const flags: Array<[string, string]> = [];
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";

    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);

      if (BOOL_LONG.has(name)) {
        if (eq !== -1) {
          refuse(`${name}=`);
        }

        flags.push([name, ""]);
      } else if (VALUE_LONG.has(name)) {
        const value = eq !== -1 ? arg.slice(eq + 1) : args[++index];

        if (value === undefined) {
          throw new RgUsageError(`rg: ${name} expects a value.`);
        }

        flags.push([name, value]);
      } else {
        refuse(name);
      }

      continue;
    }

    if (arg.startsWith("-") && arg.length > 1) {
      // Clustered short flags: `-in`, `-A3`, `-C 3`, `-efoo`.
      for (let at = 1; at < arg.length; at += 1) {
        const short = arg[at] ?? "";
        const boolName = BOOL_SHORT.get(short);
        const valueName = VALUE_SHORT.get(short);

        if (boolName) {
          flags.push([boolName, ""]);
        } else if (valueName) {
          const glued = arg.slice(at + 1);
          const value = glued.length > 0 ? glued : args[++index];

          if (value === undefined) {
            throw new RgUsageError(`rg: -${short} expects a value.`);
          }

          flags.push([valueName, value]);
          break;
        } else {
          refuse(`-${short}`);
        }
      }

      continue;
    }

    positionals.push(arg);
  }

  return { flags, positionals };
}

/** Translates a ripgrep (gitignore-style) glob into a VFS glob relative to the search root. */
function toVfsGlob(glob: string): string {
  if (glob.endsWith("/")) {
    throw new RgUsageError(`rg: directory-only glob '${glob}' is not supported; drop the trailing slash.`, "rg -g <dir>/");
  }

  if (glob.startsWith("/")) {
    return glob.slice(1);
  }

  // A glob without a slash matches a basename at any depth.
  return glob.includes("/") ? glob : `{${glob},**/${glob}}`;
}

function parseQuery(args: ReadonlyArray<string>): RgQuery {
  const { flags, positionals } = tokenize(args);
  const seen = new Set(flags.map(([name]) => name));
  const regexps: string[] = [];
  const includes: string[] = [];
  const exclude: string[] = [];
  let before: number | undefined;
  let after: number | undefined;
  let context: number | undefined;
  let maxCount: number | undefined;
  let lineNumbers = true;
  let hasAnchoredGlob = false;

  for (const [name, value] of flags) {
    switch (name) {
      case "--regexp":
        regexps.push(value);
        break;
      case "--after-context":
        after = parseCount("-A", value);
        break;
      case "--before-context":
        before = parseCount("-B", value);
        break;
      case "--context":
        context = parseCount("-C", value);
        break;
      case "--max-count":
        maxCount = parseCount("-m", value);
        break;
      case "--glob":
        hasAnchoredGlob ||= value.replace(/^!/, "").includes("/");

        if (value.startsWith("!")) {
          exclude.push(toVfsGlob(value.slice(1)));
        } else {
          includes.push(toVfsGlob(value));
        }

        break;
      case "--type": {
        const globs = RG_TYPES.get(value);

        if (!globs) {
          throw new RgUsageError(
            `rg: file type '${value}' is not known to the workspace rg. Known: ${[...RG_TYPES.keys()].join(", ")}; or use -g '*.ext'.`,
            "rg -t <unknown type>",
          );
        }

        includes.push(`{${globs.flatMap((glob) => [glob, `**/${glob}`]).join(",")}}`);
        break;
      }

      case "--line-number":
        lineNumbers = true;
        break;
      case "--no-line-number":
        lineNumbers = false;
        break;
      default:
        break;
    }
  }

  if (includes.length > 1) {
    throw new RgUsageError(
      "rg: only one -g/-t inclusion filter is supported per call; run rg once per filter (exclusions with -g '!glob' may repeat).",
      "rg several -g/-t includes",
    );
  }

  const modes = (
    [
      ["--only-matching", "only-matching"],
      ["--files-with-matches", "files"],
      ["--count", "count"],
    ] as const
  ).filter(([flag]) => seen.has(flag));

  if (modes.length > 1) {
    const combined = modes.map(([flag]) => flag);

    throw new RgUsageError(`rg: ${combined.join(" and ")} cannot be combined here; pick one.`, `rg ${combined.join(" ")}`);
  }

  const mode: OutputMode = seen.has("--quiet") ? "quiet" : (modes[0]?.[1] ?? "lines");
  const invert = seen.has("--invert-match");
  const hasContext = before !== undefined || after !== undefined || context !== undefined;

  if (mode === "only-matching" && invert) {
    throw new RgUsageError("rg: -o cannot be combined with -v here.", "rg -o -v");
  }

  if (hasContext && (mode === "only-matching" || maxCount !== undefined)) {
    const flag = mode === "only-matching" ? "-o" : "-m";

    throw new RgUsageError(`rg: ${flag} cannot be combined with -A/-B/-C here.`, `rg ${flag} with context`);
  }

  const listFiles = seen.has("--files");
  const patterns = regexps.length > 0 || listFiles ? regexps : positionals.slice(0, 1);
  const paths = regexps.length > 0 || listFiles ? positionals : positionals.slice(1);

  if (listFiles && regexps.length > 0) {
    throw new RgUsageError("rg: --files takes no pattern.");
  }

  // ripgrep anchors a glob containing `/` to the cwd, not to each searched path.
  if (hasAnchoredGlob && paths.length > 0) {
    throw new RgUsageError(
      "rg: a -g glob containing '/' cannot be combined with path arguments here; use a basename glob such as '*.ts', or drop the paths.",
      "rg -g <glob with /> with paths",
    );
  }

  if (!listFiles && patterns.length === 0) {
    throw new RgUsageError("rg: no pattern given. Usage: rg [options] <pattern> [path ...]");
  }

  return {
    patterns,
    paths,
    listFiles,
    mode,
    ignoreCase: seen.has("--ignore-case"),
    fixedStrings: seen.has("--fixed-strings"),
    wordRegexp: seen.has("--word-regexp"),
    invert,
    lineNumbers,
    hidden: seen.has("--hidden"),
    before: before ?? context ?? 0,
    after: after ?? context ?? 0,
    maxCount,
    include: includes[0],
    exclude,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The regular expression whose matches ripgrep would report for this query. */
function buildMatchSource(query: RgQuery): string {
  const parts = query.patterns.map((pattern) => (query.fixedStrings ? escapeRegExp(pattern) : pattern));
  const joined = parts.length === 1 ? (parts[0] ?? "") : parts.map((part) => `(?:${part})`).join("|");

  // ripgrep's -w: the match may not touch a word character on either side.
  return query.wordRegexp ? `(?<![A-Za-z0-9_])(?:${joined})(?![A-Za-z0-9_])` : joined;
}

/** Expands `{a,b}` alternations (nested too) into plain globs. */
function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");

  if (open === -1) {
    return [glob];
  }

  let depth = 0;
  const commas: number[] = [];

  for (let index = open; index < glob.length; index += 1) {
    const char = glob[index];

    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;

      if (depth === 0) {
        const bounds = [open, ...commas, index];
        const head = glob.slice(0, open);
        const tail = glob.slice(index + 1);

        return bounds.slice(1).flatMap((end, at) =>
          expandBraces(`${head}${glob.slice((bounds[at] ?? open) + 1, end)}${tail}`),
        );
      }
    } else if (char === "," && depth === 1) {
      commas.push(index);
    }
  }

  return [glob];
}

/** Matches a VFS glob against a root-relative path: `**` spans directories, `*` and `?` do not. */
function globToRegExp(glob: string): RegExp {
  const alternatives = expandBraces(glob).map((plain) => {
    let source = "";

    for (let index = 0; index < plain.length; index += 1) {
      const char = plain[index] ?? "";

      if (plain.startsWith("**/", index)) {
        source += "(?:.*/)?";
        index += 2;
      } else if (plain.startsWith("**", index)) {
        source += ".*";
        index += 1;
      } else if (char === "*") {
        source += "[^/]*";
      } else if (char === "?") {
        source += "[^/]";
      } else if (char === "[") {
        const close = plain.indexOf("]", index + 1);

        if (close === -1) {
          source += "\\[";
        } else {
          source += `[${plain.slice(index + 1, close).replace(/^!/, "^")}]`;
          index = close;
        }
      } else {
        source += escapeRegExp(char);
      }
    }

    return source;
  });

  return new RegExp(`^(?:${alternatives.join("|")})$`);
}

function escapeGlob(path: string): string {
  return path.replace(/[*?[{]/g, "[$&]");
}

function normalizePath(path: string): string {
  const out: string[] = [];

  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      out.pop();
    } else {
      out.push(segment);
    }
  }

  return `/${out.join("/")}`;
}

function compareBySegments(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");

  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const l = left[index] ?? "";
    const r = right[index] ?? "";

    if (l !== r) {
      return l < r ? -1 : 1;
    }
  }

  return left.length - right.length;
}

interface SearchTarget {
  /** Absolute VFS path searched. */
  readonly absolute: string;
  readonly kind: "file" | "dir";
  /** How ripgrep prints paths under this target: the argument as typed, or nothing for the cwd. */
  readonly display: string | null;
}

function displayPath(target: SearchTarget, absolute: string): string {
  if (target.kind === "file") {
    return target.display ?? absolute;
  }

  const relative = relativeTo(target.absolute, absolute);

  if (target.display === null) {
    return relative;
  }

  return target.display.endsWith("/") ? `${target.display}${relative}` : `${target.display}/${relative}`;
}

interface FileHits {
  readonly display: string;
  readonly matches: ReadonlyArray<RgGrepMatch>;
}

function formatLines(query: RgQuery, files: ReadonlyArray<FileHits>, withFilename: boolean, matcher: RegExp): string[] {
  const out: string[] = [];

  const prefix = (display: string, line: number, sep: ":" | "-"): string =>
    `${withFilename ? `${display}${sep}` : ""}${query.lineNumbers ? `${line}${sep}` : ""}`;

  if (query.mode === "files") {
    return files.map((file) => file.display);
  }

  if (query.mode === "count") {
    return files.map((file) => `${withFilename ? `${file.display}:` : ""}${file.matches.length}`);
  }

  if (query.mode === "only-matching") {
    for (const file of files) {
      for (const match of file.matches) {
        for (const found of match.text.matchAll(matcher)) {
          if (found[0].length > 0) {
            out.push(`${prefix(file.display, match.line, ":")}${found[0]}`);
          }
        }
      }
    }

    return out;
  }

  if (query.before === 0 && query.after === 0) {
    for (const file of files) {
      for (const match of file.matches) {
        out.push(`${prefix(file.display, match.line, ":")}${match.text}`);
      }
    }

    return out;
  }

  // Context: merge each match's window, then separate non-adjacent runs with `--`,
  // within a file and between files, exactly as ripgrep prints them.
  let lastPrinted: { display: string; line: number } | null = null;

  for (const file of files) {
    const window = new Map<number, { text: string; isMatch: boolean }>();

    for (const match of file.matches) {
      for (const entry of match.context ?? []) {
        if (entry.line >= match.line - query.before && entry.line <= match.line + query.after) {
          const existing = window.get(entry.line);
          window.set(entry.line, { text: entry.text, isMatch: (existing?.isMatch ?? false) || entry.isMatch });
        }
      }

      window.set(match.line, { text: match.text, isMatch: true });
    }

    for (const line of [...window.keys()].sort((a, b) => a - b)) {
      const entry = window.get(line);

      if (!entry) {
        continue;
      }

      if (lastPrinted && (lastPrinted.display !== file.display || line !== lastPrinted.line + 1)) {
        out.push("--");
      }

      out.push(`${prefix(file.display, line, entry.isMatch ? ":" : "-")}${entry.text}`);
      lastPrinted = { display: file.display, line };
    }
  }

  return out;
}

function capPerFile(matches: ReadonlyArray<RgGrepMatch>, maxCount: number | undefined): RgGrepMatch[] {
  if (maxCount === undefined) {
    return [...matches];
  }

  const perFile = new Map<string, number>();

  return matches.filter((match) => {
    const count = perFile.get(match.path) ?? 0;
    perFile.set(match.path, count + 1);

    return count < maxCount;
  });
}

async function listFiles(
  workspace: RgWorkspace,
  root: string,
  query: RgQuery,
): Promise<{ readonly files: string[]; readonly complete: boolean }> {
  const exclude = await excludesFor(workspace, root, query);
  const entries = await workspace.find(root, query.include ?? "**", exclude, FIND_LIMIT);

  return {
    files: entries.flatMap((entry) => (entry.type === "file" ? [entry.path] : [])),
    complete: entries.length < FIND_LIMIT,
  };
}

function relativeTo(root: string, absolute: string): string {
  return absolute.slice(root === "/" ? 1 : root.length + 1);
}

/**
 * The exclusions for one searched directory. ripgrep skips hidden entries, except
 * that a positive -g/-t filter whitelists any hidden path it matches.
 */
async function excludesFor(workspace: RgWorkspace, root: string, query: RgQuery): Promise<string[]> {
  const base = [...ALWAYS_EXCLUDED, ...query.exclude];

  if (query.hidden) {
    return base;
  }

  if (query.include === undefined) {
    return [...base, ".*", "**/.*"];
  }

  const include = globToRegExp(query.include);
  const hidden = await workspace.find(root, HIDDEN_GLOB, ALWAYS_EXCLUDED, FIND_LIMIT);
  const unmatched = hidden.map((entry) => relativeTo(root, entry.path)).filter((path) => !include.test(path));

  return [...base, ...unmatched.map(escapeGlob)];
}

function splitStdinLines(stdin: string): Array<{ line: number; text: string }> {
  const body = stdin.endsWith("\n") ? stdin.slice(0, -1) : stdin;

  return body.length === 0 && stdin.length === 0 ? [] : body.split("\n").map((text, index) => ({ line: index + 1, text }));
}

export async function runRg(workspace: RgWorkspace, invocation: RgInvocation): Promise<RgResult> {
  let query: RgQuery;

  try {
    query = parseQuery(invocation.args);
  } catch (err) {
    if (err instanceof RgUsageError) {
      return { stdout: "", stderr: `${err.message}\n`, exitCode: 2, unsupported: err.unsupported };
    }

    throw err;
  }

  const matchSource = buildMatchSource(query);
  const flags = query.ignoreCase ? "i" : "";
  let matcher: RegExp;

  try {
    matcher = new RegExp(matchSource, `g${flags}`);
  } catch (err) {
    return { stdout: "", stderr: `rg: regex parse error: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 2 };
  }

  // -v selects lines with no match: a negative lookahead over the whole line.
  const selectSource = query.invert ? `^(?![\\s\\S]*(?:${matchSource}))` : matchSource;
  const errors: string[] = [];
  const notes: string[] = [];

  const readsStdin = query.paths.length === 0 && !query.listFiles;

  // Empty input where DevSpace cannot see whether it was piped: never guess the workspace.
  if (readsStdin && invocation.stdinSource === "unknown" && invocation.stdin.length === 0) {
    return {
      stdout: "",
      stderr:
        "rg: DevSpace cannot tell whether this rg was given piped input (it runs inside bash -c, eval or a function), and the input is empty. To search files, name a path (rg PATTERN .); to search piped output, run rg in the top-level command.\n",
      exitCode: 2,
    };
  }

  if (readsStdin && (invocation.stdinSource === "pipe" || invocation.stdin.length > 0)) {
    const selector = new RegExp(selectSource, flags);
    const selected = splitStdinLines(invocation.stdin).filter(({ text }) => selector.test(text));

    const matches = capPerFile(
      selected.map(({ line, text }) => ({ path: "<stdin>", line, text })),
      query.maxCount,
    );

    if (query.before > 0 || query.after > 0) {
      return { stdout: "", stderr: "rg: -A/-B/-C on piped input is not supported here.\n", exitCode: 2, unsupported: "rg context on stdin" };
    }

    const lines = formatLines(query, matches.length > 0 ? [{ display: "<stdin>", matches }] : [], false, matcher);

    return {
      stdout: query.mode === "quiet" || lines.length === 0 ? "" : `${lines.join("\n")}\n`,
      stderr: "",
      exitCode: matches.length > 0 ? 0 : 1,
    };
  }

  const targets: SearchTarget[] = [];
  const pathArgs = query.paths.length > 0 ? query.paths : [null];

  for (const arg of pathArgs) {
    const absolute = normalizePath(arg === null ? invocation.cwd : arg.startsWith("/") ? arg : `${invocation.cwd}/${arg}`);
    const kind = await workspace.kind(absolute);

    if (kind === null) {
      errors.push(`rg: ${arg ?? "."}: No such file or directory (os error 2)`);
      continue;
    }

    const display = arg === null ? null : arg.length > 1 ? arg.replace(/\/+$/, "") : arg;
    targets.push({ absolute, kind, display });
  }

  const withFilename = query.paths.length > 1 || targets.some((target) => target.kind === "dir");
  const files: FileHits[] = [];
  let truncated = false;

  if (query.listFiles) {
    const listed: string[] = [];

    for (const target of targets) {
      const found = target.kind === "file" ? { files: [target.absolute], complete: true } : await listFiles(workspace, target.absolute, query);

      if (!found.complete) {
        notes.push(`rg: listing stopped after ${FIND_LIMIT} entries under ${target.display ?? "."}; the file list is incomplete.`);
      }

      for (const absolute of found.files.sort(compareBySegments)) {
        listed.push(displayPath(target, absolute));
      }
    }

    return {
      stdout: listed.length > 0 ? `${listed.join("\n")}\n` : "",
      stderr: errors.length + notes.length > 0 ? `${[...errors, ...notes].join("\n")}\n` : "",
      exitCode: errors.length > 0 ? 2 : listed.length > 0 ? 0 : 1,
    };
  }

  const limit = query.mode === "quiet" ? 1 : invocation.maxMatches;

  for (const target of targets) {
    let found: ReadonlyArray<RgGrepMatch>;

    try {
      found = await workspace.grep(selectSource, target.absolute, {
        regex: true,
        ignoreCase: query.ignoreCase,
        context: Math.max(query.before, query.after),
        // One extra match tells a complete result from a truncated one.
        limit: limit + 1,
        include: target.kind === "dir" ? query.include : undefined,
        exclude: target.kind === "dir" ? await excludesFor(workspace, target.absolute, query) : [],
      });
    } catch (err) {
      return { stdout: "", stderr: `rg: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 2 };
    }

    if (found.length > limit) {
      truncated = query.mode !== "quiet";
      found = found.slice(0, limit);
    }

    const byFile = new Map<string, RgGrepMatch[]>();

    for (const match of capPerFile(found, query.maxCount)) {
      const list = byFile.get(match.path) ?? [];
      list.push(match);
      byFile.set(match.path, list);
    }

    for (const absolute of [...byFile.keys()].sort(compareBySegments)) {
      files.push({ display: displayPath(target, absolute), matches: byFile.get(absolute) ?? [] });
    }
  }

  if (truncated) {
    notes.push(
      `rg: stopped after ${invocation.maxMatches} matching lines; results${query.mode === "count" ? " and counts" : ""} are incomplete. Narrow the pattern or paths.`,
    );
  }

  const matched = files.length > 0;

  // ripgrep reports an implicit search whose filters left nothing to search.
  if (!matched && query.paths.length === 0 && targets[0]) {
    const searchable = await listFiles(workspace, targets[0].absolute, query);

    if (searchable.files.length === 0) {
      return { stdout: "", stderr: `${NO_FILES_SEARCHED}\n`, exitCode: 2 };
    }
  }

  const lines = query.mode === "quiet" ? [] : formatLines(query, files, withFilename, matcher);
  const stderr = [...errors, ...notes];

  return {
    stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
    stderr: stderr.length > 0 ? `${stderr.join("\n")}\n` : "",
    // ripgrep: an error wins over a match, except that -q reports a found match.
    exitCode: query.mode === "quiet" && matched ? 0 : errors.length > 0 ? 2 : matched ? 0 : 1,
  };
}
