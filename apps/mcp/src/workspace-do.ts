import { DurableObject } from "cloudflare:workers";
import type { EditBlock, WorkspaceMetadata } from "@devspace/core";
import { createGitHubGateway } from "@devspace/github";
import { Effect } from "effect";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import { WorkspaceEngine, type WorkspacePersistence } from "./workspace-engine.ts";

const OpenRequestSchema = z.object({
  workspaceId: z.string().min(1),
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  repo: z.string().min(1),
  ref: z.string().optional(),
  task: z.string().optional(),
  githubToken: z.string().min(1),
});

const ReadRequestSchema = z.object({
  path: z.string().min(1),
  offset: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
});

const WriteRequestSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const EditRequestSchema = z.object({
  path: z.string().min(1),
  edits: z
    .array(
      z.object({
        oldText: z.string().min(1),
        newText: z.string(),
      }),
    )
    .min(1),
});

const BashRequestSchema = z.object({
  command: z.string().min(1),
  githubToken: z.string().optional(),
});

export class WorkspaceDO extends DurableObject<WorkerEnv> {
  private readonly engine: WorkspaceEngine;
  private initialized = false;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);

    const persistence: WorkspacePersistence = {
      saveMetadata: (meta) => {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO vfs_meta (key, value) VALUES ('metadata', ?)",
          JSON.stringify(meta),
        );
      },
      replaceBaseFiles: (files) => {
        this.ctx.storage.sql.exec("DELETE FROM vfs_base_files");
        this.ctx.storage.sql.exec("DELETE FROM vfs_files");

        for (const [path, content] of files.entries()) {
          this.ctx.storage.sql.exec(
            "INSERT INTO vfs_base_files (path, content) VALUES (?, ?)",
            path,
            content,
          );
          this.ctx.storage.sql.exec(
            "INSERT INTO vfs_files (path, content) VALUES (?, ?)",
            path,
            content,
          );
        }
      },
      upsertCurrentFile: (path, content) => {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO vfs_files (path, content) VALUES (?, ?)",
          path,
          content,
        );
      },
      deleteCurrentFile: (path) => {
        this.ctx.storage.sql.exec("DELETE FROM vfs_files WHERE path = ?", path);
      },
    };

    this.engine = new WorkspaceEngine(persistence);
  }

  private ensureLoaded(): void {
    if (this.initialized) {
      return;
    }

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS vfs_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vfs_base_files (
        path TEXT PRIMARY KEY NOT NULL,
        content TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vfs_files (
        path TEXT PRIMARY KEY NOT NULL,
        content TEXT NOT NULL
      );
    `);

    const metaRows = this.ctx.storage.sql
      .exec("SELECT value FROM vfs_meta WHERE key = 'metadata'")
      .toArray();

    const firstMeta = metaRows[0];

    if (firstMeta && firstMeta.value !== undefined && String(firstMeta.value).length > 0) {
      // SAFETY: vfs_meta stores serialized WorkspaceMetadata written exclusively by saveMetadata above.
      const parsedMeta = JSON.parse(String(firstMeta.value)) as WorkspaceMetadata;
      const baseFiles = new Map<string, string>();
      const currentFiles = new Map<string, string>();

      for (const row of this.ctx.storage.sql.exec("SELECT path, content FROM vfs_base_files").toArray()) {
        baseFiles.set(String(row.path ?? ""), String(row.content ?? ""));
      }

      for (const row of this.ctx.storage.sql.exec("SELECT path, content FROM vfs_files").toArray()) {
        currentFiles.set(String(row.path ?? ""), String(row.content ?? ""));
      }

      this.engine.loadFromSnapshot(parsedMeta, baseFiles, currentFiles, false);
    }

    this.initialized = true;
  }

  public override async fetch(request: Request): Promise<Response> {
    this.ensureLoaded();
    const url = new URL(request.url);

    try {
      if (url.pathname === "/open" && request.method === "POST") {
        const body = OpenRequestSchema.parse(await request.json());

        if (this.engine.isHydrated() && this.engine.getMetadata().repo === body.repo) {
          const meta = this.engine.getMetadata();

          return Response.json({
            resumed: true,
            metadata: meta,
            topLevel: this.engine.listTopLevelEntries(),
            agentsContent: this.engine.getAgentsFileContent(),
            diff: this.engine.getDiff(),
          });
        }

        const github = createGitHubGateway(body.githubToken);
        const snapshot = await Effect.runPromise(github.hydrateRepo(body.repo, body.ref));
        const now = new Date().toISOString();

        const metadata: WorkspaceMetadata = {
          workspaceId: body.workspaceId,
          organizationId: body.organizationId,
          userId: body.userId,
          repo: snapshot.repo,
          baseRef: snapshot.baseRef,
          baseSha: snapshot.baseSha,
          branchName: `devspace/${body.workspaceId}`,
          task: body.task,
          createdAt: now,
          updatedAt: now,
          setupState: snapshot.setupState,
        };

        this.engine.loadFromSnapshot(metadata, snapshot.files, undefined, true);

        return Response.json({
          resumed: false,
          metadata,
          hydratedFileCount: snapshot.files.size,
          skippedFilesCount: snapshot.skippedFilesCount,
          topLevel: this.engine.listTopLevelEntries(),
          agentsContent: this.engine.getAgentsFileContent(),
          diff: this.engine.getDiff(),
        });
      }

      if (!this.engine.isHydrated()) {
        return Response.json({ error: "Workspace is not hydrated. Call open_workspace first." }, { status: 404 });
      }

      if (url.pathname === "/read" && request.method === "POST") {
        const body = ReadRequestSchema.parse(await request.json());
        const content = await Effect.runPromise(this.engine.readFile(body.path, body.offset, body.limit));

        return Response.json({ content });
      }

      if (url.pathname === "/write" && request.method === "POST") {
        const body = WriteRequestSchema.parse(await request.json());
        const result = await Effect.runPromise(this.engine.writeFile(body.path, body.content));

        return Response.json(result);
      }

      if (url.pathname === "/edit" && request.method === "POST") {
        const body = EditRequestSchema.parse(await request.json());
        const edits: ReadonlyArray<EditBlock> = body.edits;
        const result = await Effect.runPromise(this.engine.editFile(body.path, edits));

        return Response.json(result);
      }

      if (url.pathname === "/bash" && request.method === "POST") {
        const body = BashRequestSchema.parse(await request.json());
        const github = body.githubToken ? createGitHubGateway(body.githubToken) : null;
        const output = await this.engine.execBash(body.command, github);

        return Response.json(output);
      }

      if (url.pathname === "/diff" && request.method === "GET") {
        return Response.json(this.engine.getDiff());
      }

      if (url.pathname === "/status" && request.method === "GET") {
        return Response.json({
          metadata: this.engine.getMetadata(),
          diff: this.engine.getDiff(),
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      return Response.json({ error: message }, { status: 400 });
    }
  }
}
