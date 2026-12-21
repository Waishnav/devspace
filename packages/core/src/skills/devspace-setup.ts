import type { RepoSetupState } from "../types.ts";

export const DEVSPACE_VERIFY_WORKFLOW_PATH = ".github/workflows/devspace-verify.yml";
export const DEVSPACE_DEVCONTAINER_PATH = ".devcontainer/devspace/devcontainer.json";
export const VIRTUAL_SETUP_SKILL_PATH = ".devspace/skills/devspace-setup.md";

export const DEVSPACE_SETUP_SKILL_NAME = "devspace-setup";

/**
 * Branch namespace only `devspace verify` writes to. It is never a workspace's working branch
 * (`devspace/<workspace_id>`), so verify's force-push and cleanup can never touch an agent's work.
 */
export const VERIFY_SHADOW_REF_PREFIX = "devspace-verify/";

/** The branch `devspace verify` force-pushes a workspace's changes to and dispatches CI on. */
export function verifyShadowRefFor(workspaceId: string): string {
  return `${VERIFY_SHADOW_REF_PREFIX}${workspaceId}`;
}

/** Name of the `--cmd` step. On resume, a successful step of this name means a command ran. */
export const DEVSPACE_COMMAND_STEP_NAME = "DevSpace command";

/**
 * The workflow `devspace verify` dispatches. It is one-shot: dispatched on the workspace's shadow
 * branch, it runs once and exits. The model-chosen target and command reach the job only through
 * environment variables, never interpolated into a script, and the job gets no secrets.
 */
export const DEVSPACE_VERIFY_WORKFLOW_TEMPLATE = `name: DevSpace Verify

on:
  workflow_dispatch:
    inputs:
      target:
        description: What to verify (all, test, typecheck, ...)
        type: string
        default: all
      command:
        description: One-shot command from \`devspace verify --cmd\` (runs instead of the target)
        type: string
        default: ""

permissions:
  contents: read

concurrency:
  group: devspace-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    env:
      CI: true
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      # Replace with this repository's toolchain, dependency install and cache.
      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: DevSpace target
        if: inputs.command == ''
        env:
          DEVSPACE_TARGET: \${{ inputs.target }}
        # Map each target to this repository's real scripts.
        run: |
          case "$DEVSPACE_TARGET" in
            all) npm test && npm run typecheck ;;
            test) npm test ;;
            typecheck) npm run typecheck ;;
            *) echo "Unknown target: $DEVSPACE_TARGET (expected all, test or typecheck)" >&2; exit 2 ;;
          esac

      - name: ${DEVSPACE_COMMAND_STEP_NAME}
        if: inputs.command != ''
        env:
          DEVSPACE_CMD: \${{ inputs.command }}
        run: bash -lc "$DEVSPACE_CMD" < /dev/null
`;

export const DEVSPACE_SETUP_SKILL_CONTENT = `# DevSpace Setup Skill

This repository is not yet set up for DevSpace's Edge VFS + GitHub Actions verification loop.

## Your Goal
Inspect this repository's package manager, toolchain, dependency caching, monorepo layout and existing CI workflows, then add a workflow that makes \`devspace verify [target]\` and \`devspace verify --cmd "<command>"\` fast and reliable.

## What to Add
1. **\`${DEVSPACE_VERIFY_WORKFLOW_PATH}\`**, starting from the template below. Adapt only:
   - the toolchain setup, dependency install and cache steps (pnpm store, npm cache, cargo, uv, ...);
   - the \`case\` mapping each target (\`all\`, \`test\`, \`typecheck\`, a package name, ...) to the repository's real scripts.

   Keep the rest exactly as written. DevSpace relies on it:
   - \`on: workflow_dispatch\` only. DevSpace dispatches the run on the workspace's shadow branch; a \`push\` trigger would run CI twice.
   - inputs \`target\` (default \`all\`) and \`command\` (default empty);
   - \`permissions: contents: read\`, and no secrets in the job;
   - \`timeout-minutes: 5\` and one concurrent run per ref, cancelling the previous one;
   - the target and command pass through environment variables; the command runs as \`bash -lc "$DEVSPACE_CMD" < /dev/null\`. Never interpolate \`\${{ inputs.* }}\` into a script.

\`\`\`yaml
${DEVSPACE_VERIFY_WORKFLOW_TEMPLATE}\`\`\`

2. **\`AGENTS.md\`**: list the available \`devspace verify <target>\` targets, and note that the Edge VFS has no \`node_modules\` or native toolchain: batch edits in the VFS, then validate with \`devspace verify\` before opening a PR.

## Workflow
1. Read \`package.json\`, lockfiles and \`.github/workflows/*\` to learn the exact scripts and versions.
2. Write the workflow and update \`AGENTS.md\`.
3. Call \`show_changes\` so the user can review, then commit and open a PR with \`gh pr create\`. \`devspace verify\` can use the workflow once it is on the default branch.
`;

/**
 * Whether a workflow's \`workflow_dispatch\` trigger declares a \`command\` input. A line scan of the
 * \`on.workflow_dispatch.inputs\` block is enough for the workflows the setup skill writes and for
 * hand-written ones in block style; a flow-style or anchored trigger reads as no \`command\` input,
 * so \`--cmd\` is refused rather than dispatched with an input GitHub would reject.
 */
export function workflowDeclaresCommandInput(workflowYaml: string): boolean {
  const lines = workflowYaml.split(/\r?\n/).filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"));
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const key = (line: string) => /^\s*["']?([\w-]+)["']?\s*:/.exec(line)?.[1];

  const dispatchAt = lines.findIndex((line) => key(line) === "workflow_dispatch");

  if (dispatchAt === -1) {
    return false;
  }

  const dispatchIndent = indentOf(lines[dispatchAt] ?? "");
  let inputsIndent: number | null = null;
  let childIndent: number | null = null;

  for (const line of lines.slice(dispatchAt + 1)) {
    const indent = indentOf(line);

    if (indent <= dispatchIndent) {
      return false;
    }

    if (inputsIndent === null) {
      if (key(line) === "inputs") {
        inputsIndent = indent;
      }

      continue;
    }

    if (indent <= inputsIndent) {
      return false;
    }

    childIndent ??= indent;

    if (indent === childIndent && key(line) === "command") {
      return true;
    }
  }

  return false;
}

/**
 * What a repository has set up for DevSpace, from its file paths and, when it has one, the content
 * of its verify workflow.
 */
export function detectRepoSetupState(
  filePaths: ReadonlyArray<string>,
  verifyWorkflowContent?: string | null,
): RepoSetupState {
  const workflowPaths: string[] = [];
  const agentsFiles: string[] = [];
  let hasDevspaceWorkflow = false;
  let hasDevspaceDevcontainer = false;

  for (const filePath of filePaths) {
    const normalized = filePath.replace(/^\/+/, "");

    if (normalized.startsWith(".github/workflows/") && (normalized.endsWith(".yml") || normalized.endsWith(".yaml"))) {
      workflowPaths.push(normalized);

      // Only the exact path: verify dispatches the workflow by this file name.
      if (normalized === DEVSPACE_VERIFY_WORKFLOW_PATH) {
        hasDevspaceWorkflow = true;
      }
    }

    if (normalized === DEVSPACE_DEVCONTAINER_PATH) {
      hasDevspaceDevcontainer = true;
    }

    const baseName = normalized.split("/").pop() ?? "";

    if (baseName === "AGENTS.md" || baseName === "CLAUDE.md") {
      agentsFiles.push(normalized);
    }
  }

  return {
    hasDevspaceWorkflow,
    supportsVerifyCommand:
      hasDevspaceWorkflow && workflowDeclaresCommandInput(verifyWorkflowContent ?? ""),
    hasDevspaceDevcontainer,
    hasAgentsFile: agentsFiles.length > 0,
    workflowPaths: workflowPaths.sort(),
    agentsFiles: agentsFiles.sort(),
  };
}
