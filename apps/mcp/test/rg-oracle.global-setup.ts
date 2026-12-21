/**
 * Builds the oracle for the workspace `rg`: seeded random file trees and rg
 * invocations, answered by the real ripgrep binary on the host. The workerd test
 * replays each invocation through WorkspaceDO and requires identical output.
 *
 * Runs in Node (vitest globalSetup) because workerd cannot spawn processes.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestProject } from "vitest/node";

export interface RgOracleCase {
  readonly args: ReadonlyArray<string>;
  readonly stdout: string;
  readonly exitCode: number;
}

export interface RgOracleTree {
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly cases: ReadonlyArray<RgOracleCase>;
}

declare module "vitest" {
  export interface ProvidedContext {
    rgOracle: { readonly available: boolean; readonly trees: ReadonlyArray<RgOracleTree> };
  }
}

const TREES = 20;
const CASES_PER_TREE = 40;

function mulberry32(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["foo", "bar", "Foo", "FOO", "baz", "foo_bar", "x-foo-", "-foo", "a.c", "abc", "42", "7", "qux", "foobar"];
const DIRS = ["", "src", "src/sub", "lib", "docs", ".hidden", "src/.cache"];
const NAMES = ["a.ts", "b.md", "c.txt", "d.json", "e.js", "a-b.ts", "z.tsx", "notes.yaml"];
const PATTERNS = ["foo", "bar", "baz", "Foo", "fo+", "^foo", "bar$", "a.c", "foo|baz", "[0-9]+", "x-foo", "qux", "-foo"];
const GLOBS = ["*.ts", "!*.md", "*.{ts,js}", "!src", "src/**", "!lib/**"];
const TYPES = ["ts", "md", "js", "json", "yaml"];

function pick<T>(rand: () => number, items: ReadonlyArray<T>): T {
  // SAFETY: callers pass non-empty arrays.
  return items[Math.floor(rand() * items.length)] as T;
}

function generateFiles(rand: () => number): Array<{ path: string; content: string }> {
  const files = new Map<string, string>();
  const count = 4 + Math.floor(rand() * 8);

  for (let index = 0; index < count; index += 1) {
    const path = [pick(rand, DIRS), pick(rand, NAMES)].filter(Boolean).join("/");
    const lineCount = Math.floor(rand() * 14);
    const lines: string[] = [];

    for (let line = 0; line < lineCount; line += 1) {
      const words = Array.from({ length: Math.floor(rand() * 4) }, () => pick(rand, WORDS));
      lines.push(words.join(rand() < 0.2 ? "," : " "));
    }

    const trailingNewline = lines.length > 0 && rand() < 0.85 ? "\n" : "";
    files.set(path, `${lines.join("\n")}${trailingNewline}`);
  }

  return [...files.entries()].map(([path, content]) => ({ path, content }));
}

function generateArgs(rand: () => number, files: ReadonlyArray<{ path: string }>): string[] {
  const bools: string[] = [];
  const valued: string[] = [];
  const chance = (p: number) => rand() < p;

  for (const [flag, probability] of [["i", 0.25], ["F", 0.15], ["w", 0.2], ["N", 0.1]] as const) {
    if (chance(probability)) {
      bools.push(flag);
    }
  }

  // At most one output mode, as the shim refuses combinations of them.
  const mode = pick(rand, ["lines", "lines", "lines", "o", "l", "c", "q"]);
  const invert = mode !== "o" && chance(0.2);

  if (invert) {
    bools.push("v");
  }

  if (mode !== "lines") {
    bools.push(mode);
  }

  const contextAllowed = mode === "lines" || mode === "l" || mode === "c" || mode === "q";
  const useMax = chance(0.15);

  if (useMax) {
    const n = String(1 + Math.floor(rand() * 2));
    valued.push(...(chance(0.5) ? [`-m${n}`] : ["-m", n]));
  } else if (contextAllowed && chance(0.35)) {
    const form = pick(rand, ["A", "B", "C", "AB", "CA"]);

    for (const letter of form) {
      const n = String(Math.floor(rand() * 3));
      valued.push(...(chance(0.5) ? [`-${letter}${n}`] : [`-${letter}`, n]));
    }
  }

  let paths: string[] = [];
  const pathRoll = rand();
  const existing = files.flatMap((file) => (file.path.split("/").some((segment) => segment.startsWith(".")) ? [] : [file.path]));

  if (pathRoll < 0.35) {
    paths = [];
  } else if (pathRoll < 0.55) {
    paths = [pick(rand, ["src", "./src", "src/", "lib", "."])];
  } else if (pathRoll < 0.7 && existing.length > 0) {
    paths = [pick(rand, existing)];
  } else if (pathRoll < 0.85) {
    paths = ["src", pick(rand, ["lib", "docs", ...existing.slice(0, 2)])];
  } else if (pathRoll < 0.92) {
    paths = ["src", "nope"];
  } else {
    paths = [".hidden"];
  }

  const filter = rand();

  if (filter < 0.15) {
    const glob = pick(rand, GLOBS);

    // Slash globs are refused alongside path arguments; keep them to the cwd case.
    if (!glob.includes("/") || paths.length === 0) {
      valued.push("-g", glob);
    }
  } else if (filter < 0.25) {
    valued.push(chance(0.5) ? "-t" : "--type", pick(rand, TYPES));
  }

  if (chance(0.1)) {
    valued.push("--hidden");
  }

  // With -o and overlapping alternatives (`x-foo-` against `fo+|-foo`) ripgrep's
  // engine reports `foo`, not the leftmost-first `-foo`; that is not reproducible,
  // so -o cases use single-alternative patterns.
  const patternPool = mode === "o" ? PATTERNS.filter((pattern) => !pattern.includes("|")) : PATTERNS;

  const patternArgs =
    mode !== "o" && chance(0.15)
      ? ["-e", pick(rand, patternPool), "-e", pick(rand, patternPool)]
      : [pick(rand, patternPool)];

  const clustered = bools.length > 0 ? (chance(0.5) ? [`-${bools.join("")}`] : bools.map((flag) => `-${flag}`)) : [];

  if (patternArgs[0] === "-e") {
    return [...clustered, ...valued, ...patternArgs, ...paths];
  }

  // A pattern starting with `-` must follow `--`, as in real use.
  const pattern = patternArgs[0] ?? "foo";

  return pattern.startsWith("-")
    ? [...clustered, ...valued, "--", pattern, ...paths]
    : [...clustered, ...valued, pattern, ...paths];
}

export default function setup(project: TestProject): void {
  const probe = spawnSync("rg", ["--version"], { encoding: "utf8" });

  if (probe.status !== 0) {
    project.provide("rgOracle", { available: false, trees: [] });

    return;
  }

  const root = mkdtempSync(join(tmpdir(), "rg-oracle-"));
  const trees: RgOracleTree[] = [];

  try {
    for (let treeIndex = 0; treeIndex < TREES; treeIndex += 1) {
      const rand = mulberry32(0x5eed + treeIndex);
      const files = generateFiles(rand);
      const dir = join(root, `tree-${treeIndex}`);

      for (const file of files) {
        mkdirSync(dirname(join(dir, file.path)), { recursive: true });
        writeFileSync(join(dir, file.path), file.content);
      }

      const cases: RgOracleCase[] = [];

      for (let caseIndex = 0; caseIndex < CASES_PER_TREE; caseIndex += 1) {
        const args = generateArgs(rand, files);

        // The workspace rg prints line numbers by default; an explicit -N later in args wins.
        const result = spawnSync("rg", ["--sort", "path", "--no-heading", "--color", "never", "-n", ...args], {
          cwd: dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

        cases.push({ args, stdout: result.stdout, exitCode: result.status ?? -1 });
      }

      trees.push({ files, cases });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  project.provide("rgOracle", { available: true, trees });
}
