export const HEAVY_BINARY_NAMES: ReadonlyArray<string> = [
  "pnpm",
  "npm",
  "bun",
  "yarn",
  "npx",
  "tsc",
  "vitest",
  "jest",
  "playwright",
  "cargo",
  "rustc",
  "pytest",
  "python3",
  "python",
  "go",
  "docker",
];

/** The redirect's CI suggestion; the agent-facing contract drops it where the repository has no CI. */
export const HEAVY_BINARY_VERIFY_LINE = `Verify in CI instead: devspace verify [target], or devspace verify --cmd "<command>" to run one command there.`;

export function formatHeavyBinaryRedirect(commandName: string, args: ReadonlyArray<string>): string {
  const fullCommand = args.length > 0 ? `${commandName} ${args.join(" ")}` : commandName;

  return [
    `[devspace] "${commandName}" cannot run in the Edge VFS (no local node_modules or native runtime).`,
    `Attempted: ${fullCommand}`,
    HEAVY_BINARY_VERIFY_LINE,
    `For multi-file edits or inspection, use the read/edit tools or built-in rg/grep/sed/git/gh.`,
  ].join("\n");
}
