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

export function formatHeavyBinaryRedirect(commandName: string, args: ReadonlyArray<string>): string {
  const fullCommand = args.length > 0 ? `${commandName} ${args.join(" ")}` : commandName;

  return [
    `[devspace] "${commandName}" cannot run in the Edge VFS (no local node_modules or native runtime).`,
    `Attempted: ${fullCommand}`,
    `Verify in CI instead: devspace verify [target], or devspace verify --cmd "<command>" to run one command there.`,
    `For multi-file edits or inspection, use the read/edit tools or built-in rg/grep/sed/git/gh.`,
  ].join("\n");
}
