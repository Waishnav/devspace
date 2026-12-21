import type { RepoSetupState } from "../types.ts";

export const DEVSPACE_VERIFY_WORKFLOW_PATH = ".github/workflows/devspace-verify.yml";
export const VIRTUAL_SETUP_SKILL_PATH = ".devspace/skills/devspace-setup.md";

export const DEVSPACE_SETUP_SKILL_NAME = "devspace-setup";

export const DEVSPACE_SETUP_SKILL_CONTENT = `# DevSpace Setup Skill

This repository is not yet optimized for DevSpace's Edge VFS + GitHub CI verification loop.

## Your Goal
Inspect this repository's real package manager, language toolchain, caching strategy, monorepo structure, and existing CI workflows, then open a PR that makes \`devspace verify [target]\` fast and reliable for everyone on the team.

## What to Add or Update
1. **Create \`.github/workflows/devspace-verify.yml\`**
   - Trigger on \`workflow_dispatch\` with two string inputs:
     - \`ref\` (required: false, default: \`""\`) — the ephemeral shadow ref (e.g. \`devspace/ws_...\`) to check out
     - \`target\` (required: false, default: \`"all"\`) — optional target selector such as \`typecheck\`, \`lint\`, \`test\`, or a package name
   - Also allow \`push\` on \`branches: ["devspace/*"]\` as a fast fallback when needed, with \`concurrency\` cancelling stale runs per ref.
   - Check out \`\${{ inputs.ref || github.ref }}\` cleanly.
   - Configure dependency caching (pnpm store / npm cache / cargo cache / uv cache) so cold verification stays fast.
   - Run the repo's real static checks and unit tests based on \`inputs.target\`.
2. **Update or create \`AGENTS.md\`**
   - Document the available \`devspace verify <target>\` commands for this repo.
   - Remind future agents that DevSpace's Edge VFS has no local \`node_modules\` or native compiler; batch edits cleanly in the VFS, then run \`devspace verify\` to validate on CI before opening a PR.

## Workflow
1. Read \`package.json\`, lockfiles, and existing \`.github/workflows/*\` files to understand exact scripts and versions.
2. Write \`.github/workflows/devspace-verify.yml\` and update \`AGENTS.md\`.
3. Call \`show_changes\` so the user can review, then commit and open a PR using \`gh pr create\`.
`;

export function detectRepoSetupState(filePaths: ReadonlyArray<string>): RepoSetupState {
  const workflowPaths: string[] = [];
  const agentsFiles: string[] = [];
  let hasDevspaceWorkflow = false;

  for (const filePath of filePaths) {
    const normalized = filePath.replace(/^\/+/, "");

    if (normalized.startsWith(".github/workflows/") && (normalized.endsWith(".yml") || normalized.endsWith(".yaml"))) {
      workflowPaths.push(normalized);

      if (normalized === DEVSPACE_VERIFY_WORKFLOW_PATH || normalized === ".github/workflows/devspace-verify.yaml") {
        hasDevspaceWorkflow = true;
      }
    }

    const baseName = normalized.split("/").pop() ?? "";

    if (baseName === "AGENTS.md" || baseName === "CLAUDE.md") {
      agentsFiles.push(normalized);
    }
  }

  return {
    hasDevspaceWorkflow,
    hasAgentsFile: agentsFiles.length > 0,
    workflowPaths: workflowPaths.sort(),
    agentsFiles: agentsFiles.sort(),
  };
}
