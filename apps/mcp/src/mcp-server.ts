import {
  DEVSPACE_SETUP_SKILL_NAME,
  parseRepoFullName,
  type AuthenticatedPrincipal,
  type BashExecutionOutput,
  type WorkspaceDiffSummary,
  type WorkspaceMetadata,
} from "@devspace/core";
import { createDb, workspace } from "@devspace/db";
import { createGitHubGateway } from "@devspace/github";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import { VIRTUAL_SETUP_SKILL_PATH } from "./workspace-engine.ts";

interface OpenDoResponse {
  readonly resumed?: boolean;
  readonly metadata?: WorkspaceMetadata;
  readonly hydratedFileCount?: number;
  readonly skippedFilesCount?: number;
  readonly topLevel?: ReadonlyArray<string>;
  readonly agentsContent?: string | null;
  readonly error?: string;
}

interface ReadDoResponse {
  readonly content?: string;
  readonly error?: string;
}

interface WriteDoResponse {
  readonly path?: string;
  readonly bytes?: number;
  readonly error?: string;
}

interface EditDoResponse {
  readonly path?: string;
  readonly appliedCount?: number;
  readonly error?: string;
}

interface BashDoResponse extends Partial<BashExecutionOutput> {
  readonly error?: string;
}

interface DiffDoResponse extends Partial<WorkspaceDiffSummary> {
  readonly error?: string;
}

function getWorkspaceStub(env: WorkerEnv, workspaceId: string): DurableObjectStub {
  const doId = env.WORKSPACE_DO.idFromName(workspaceId);

  return env.WORKSPACE_DO.get(doId);
}

export function createDevSpaceMcpServer(env: WorkerEnv, principal: AuthenticatedPrincipal): McpServer {
  const server = new McpServer({
    name: "devspace",
    version: "2.0.0",
  });

  server.registerTool(
    "list_repos",
    {
      title: "List GitHub Repositories",
      description:
        "List GitHub repositories accessible to the authenticated user so you can choose a repo for open_workspace.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe("Maximum repositories to return (default 25)."),
      },
    },
    async ({ limit }) => {
      if (!principal.githubToken) {
        return {
          isError: true,
          content: [{ type: "text", text: "No GitHub token linked to this session. Sign in with GitHub at DevSpace." }],
        };
      }

      const gateway = createGitHubGateway(principal.githubToken);
      const exit = await Effect.runPromiseExit(gateway.listRepos(limit ?? 25));

      if (exit._tag === "Failure") {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to list repos: ${String(exit.cause)}` }],
        };
      }

      const lines: string[] = [];

      for (const repo of exit.value) {
        lines.push(`${repo.fullName} (${repo.defaultBranch}, ${repo.private ? "private" : "public"}) — ${repo.description}`);
      }

      return {
        content: [
          {
            type: "text",
            text: lines.length > 0 ? lines.join("\n") : "No repositories found.",
          },
        ],
      };
    },
  );

  server.registerTool(
    "open_workspace",
    {
      title: "Open Edge VFS Workspace",
      description:
        "Hydrate a GitHub repository into a fast Cloudflare Edge Virtual Filesystem (or resume an existing workspace_id). Always reuse the returned workspace_id for read, edit, write, bash, and show_changes.",
      inputSchema: {
        repo: z.string().min(1).describe("GitHub repository in 'owner/repo' format."),
        ref: z.string().optional().describe("Branch, tag, or commit SHA to hydrate (defaults to repo default branch)."),
        branch: z.string().optional().describe("Optional new working branch name to create from ref (defaults to devspace/<workspace_id>)."),
        workspace_id: z.string().optional().describe("Existing workspace_id to resume."),
        task: z.string().optional().describe("Short description of the task you are working on."),
      },
    },
    async ({ repo, ref, branch, workspace_id, task }) => {
      if (!principal.githubToken) {
        return {
          isError: true,
          content: [{ type: "text", text: "No GitHub token linked to this session. Sign in with GitHub first." }],
        };
      }

      const parsedRepo = parseRepoFullName(repo);

      if (!parsedRepo) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid repo "${repo}". Use "owner/repo".` }],
        };
      }

      const workspaceId = workspace_id ?? `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const stub = getWorkspaceStub(env, workspaceId);

      const response = await stub.fetch("https://workspace.internal/open", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevSpace-Org-Id": principal.organizationId,
        },
        body: JSON.stringify({
          workspaceId,
          organizationId: principal.organizationId,
          userId: principal.userId,
          repo: parsedRepo.fullName,
          ref,
          branch,
          task,
          githubToken: principal.githubToken,
          githubLogin: principal.githubLogin,
        }),
      });

      // SAFETY: WorkspaceDO /open returns OpenDoResponse JSON.
      const data = (await response.json()) as OpenDoResponse;

      if (!response.ok || !data.metadata) {
        return {
          isError: true,
          content: [{ type: "text", text: `open_workspace failed: ${data.error ?? "unknown error"}` }],
        };
      }

      const db = createDb(env.DB);
      const now = new Date();

      try {
        await db
          .insert(workspace)
          .values({
            id: workspaceId,
            organizationId: principal.organizationId,
            userId: principal.userId,
            repoFullName: data.metadata.repo,
            baseRef: data.metadata.baseRef,
            baseSha: data.metadata.baseSha,
            branchName: data.metadata.branchName,
            task: task ?? null,
            status: "active",
            dirtyFilesCount: 0,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: workspace.id,
            set: { updatedAt: now },
          });
      } catch {
        // Control-plane metadata write is best-effort if local D1 hasn't been migrated yet.
      }

      const lines: string[] = [
        `${data.resumed ? "Resumed" : "Opened"} workspace ${workspaceId} for ${data.metadata.repo}`,
        `Base: ${data.metadata.baseRef} (${data.metadata.baseSha.slice(0, 8)}) | Branch: ${data.metadata.branchName}`,
        `Environment: Cloudflare Edge VFS (no local node_modules or native compiler; batch edits in VFS and verify in CI with \`devspace verify [target]\`).`,
      ];

      if (data.topLevel && data.topLevel.length > 0) {
        lines.push(`Top-level entries: ${data.topLevel.join(", ")}`);
      }

      if (data.metadata.setupState.hasDevspaceWorkflow) {
        lines.push(`CI Verification: configured (.github/workflows/devspace-verify.yml).`);
      } else {
        lines.push(
          `CI Verification: NOT configured yet. Built-in skill \`${DEVSPACE_SETUP_SKILL_NAME}\` is available — read \`${VIRTUAL_SETUP_SKILL_PATH}\` if the user wants to configure fast CI verification for this repo.`,
        );
      }

      if (data.agentsContent) {
        lines.push("", "--- Loaded AGENTS.md ---", data.agentsContent.slice(0, 4000));
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

  server.registerTool(
    "read",
    {
      title: "Read File",
      description: "Read a file from the Edge VFS workspace with line numbers.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1).describe("Relative file path inside the workspace."),
        offset: z.number().int().positive().optional().describe("1-indexed start line."),
        limit: z.number().int().positive().optional().describe("Max lines to return (default 500)."),
      },
    },
    async ({ workspace_id, path, offset, limit }) => {
      const stub = getWorkspaceStub(env, workspace_id);

      const response = await stub.fetch("https://workspace.internal/read", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevSpace-Org-Id": principal.organizationId,
        },
        body: JSON.stringify({ path, offset, limit }),
      });

      // SAFETY: WorkspaceDO /read returns ReadDoResponse JSON.
      const data = (await response.json()) as ReadDoResponse;

      if (!response.ok || data.content === undefined) {
        return {
          isError: true,
          content: [{ type: "text", text: data.error ?? "Failed to read file." }],
        };
      }

      return { content: [{ type: "text", text: data.content }] };
    },
  );

  server.registerTool(
    "write",
    {
      title: "Write File",
      description: "Create or overwrite a file in the Edge VFS workspace.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1),
        content: z.string(),
      },
    },
    async ({ workspace_id, path, content }) => {
      const stub = getWorkspaceStub(env, workspace_id);

      const response = await stub.fetch("https://workspace.internal/write", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevSpace-Org-Id": principal.organizationId,
        },
        body: JSON.stringify({ path, content }),
      });

      // SAFETY: WorkspaceDO /write returns WriteDoResponse JSON.
      const data = (await response.json()) as WriteDoResponse;

      if (!response.ok || !data.path) {
        return {
          isError: true,
          content: [{ type: "text", text: data.error ?? "Failed to write file." }],
        };
      }

      return {
        content: [{ type: "text", text: `Wrote ${data.bytes ?? 0} bytes to ${data.path}` }],
      };
    },
  );

  server.registerTool(
    "edit",
    {
      title: "Edit File",
      description: "Replace one or more exact, unique, non-overlapping text blocks in a workspace file.",
      inputSchema: {
        workspace_id: z.string().min(1),
        path: z.string().min(1),
        edits: z
          .array(
            z.object({
              old_text: z.string().min(1),
              new_text: z.string(),
            }),
          )
          .min(1),
      },
    },
    async ({ workspace_id, path, edits }) => {
      const normalizedEdits = edits.map((item) => ({
        oldText: item.old_text,
        newText: item.new_text,
      }));

      const stub = getWorkspaceStub(env, workspace_id);

      const response = await stub.fetch("https://workspace.internal/edit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevSpace-Org-Id": principal.organizationId,
        },
        body: JSON.stringify({ path, edits: normalizedEdits }),
      });

      // SAFETY: WorkspaceDO /edit returns EditDoResponse JSON.
      const data = (await response.json()) as EditDoResponse;

      if (!response.ok || !data.path) {
        return {
          isError: true,
          content: [{ type: "text", text: data.error ?? "Failed to edit file." }],
        };
      }

      return {
        content: [{ type: "text", text: `Applied ${data.appliedCount ?? normalizedEdits.length} edit(s) to ${data.path}` }],
      };
    },
  );

  server.registerTool(
    "bash",
    {
      title: "Run VFS Shell Command",
      description:
        "Run shell commands in the Edge VFS isolate (supports rg, nl, grep, sed, head, tail, cat, ls, git, gh, and `devspace verify [target]`). Heavy local runtimes (pnpm, tsc, vitest, cargo, pytest) redirect to `devspace verify`.",
      inputSchema: {
        workspace_id: z.string().min(1),
        command: z.string().min(1),
      },
    },
    async ({ workspace_id, command }) => {
      const stub = getWorkspaceStub(env, workspace_id);

      const response = await stub.fetch("https://workspace.internal/bash", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-DevSpace-Org-Id": principal.organizationId,
        },
        body: JSON.stringify({
          command,
          githubToken: principal.githubToken,
        }),
      });

      // SAFETY: WorkspaceDO /bash returns BashDoResponse JSON.
      const data = (await response.json()) as BashDoResponse;

      if (!response.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: data.error ?? "Command failed." }],
        };
      }

      const chunks: string[] = [];

      if (data.stdout && data.stdout.length > 0) {
        chunks.push(data.stdout.trimEnd());
      }

      if (data.stderr && data.stderr.length > 0) {
        chunks.push(data.stderr.trimEnd());
      }

      if (chunks.length === 0) {
        chunks.push(`(exit code ${data.exitCode ?? 0})`);
      }

      return {
        isError: (data.exitCode ?? 0) !== 0,
        content: [{ type: "text", text: chunks.join("\n") }],
      };
    },
  );

  server.registerTool(
    "show_changes",
    {
      title: "Show Workspace Changes",
      description: "Inspect the combined unified diff of all changes made in this workspace against its base commit.",
      inputSchema: {
        workspace_id: z.string().min(1),
      },
    },
    async ({ workspace_id }) => {
      const stub = getWorkspaceStub(env, workspace_id);

      const response = await stub.fetch("https://workspace.internal/diff", {
        method: "GET",
        headers: { "X-DevSpace-Org-Id": principal.organizationId },
      });

      // SAFETY: WorkspaceDO /diff returns DiffDoResponse JSON.
      const diff = (await response.json()) as DiffDoResponse;

      if (!response.ok || !diff.files) {
        return {
          isError: true,
          content: [{ type: "text", text: diff.error ?? "Failed to compute diff." }],
        };
      }

      const db = createDb(env.DB);

      try {
        await db
          .update(workspace)
          .set({ dirtyFilesCount: diff.files.length, updatedAt: new Date() })
          .where(eq(workspace.id, workspace_id));
      } catch {
        // Best-effort metadata update.
      }

      if (diff.files.length === 0) {
        return { content: [{ type: "text", text: "No changes in workspace." }] };
      }

      const reviewUrl = `${env.APP_URL.replace(/\/$/, "")}/workspaces/${workspace_id}`;

      const header = [
        `${diff.files.length} file(s) changed (+${diff.totalAdditions ?? 0} -${diff.totalDeletions ?? 0}) on ${diff.repo ?? ""}`,
        `Review diff UI: ${reviewUrl}`,
        "",
        diff.unifiedDiff ?? "",
      ].join("\n");

      return {
        content: [{ type: "text", text: header }],
      };
    },
  );

  return server;
}
