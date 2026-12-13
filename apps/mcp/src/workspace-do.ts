import { DurableObject } from "cloudflare:workers";
import { Workspace } from "@cloudflare/computer";
import {
  WorkspaceFsAdapter,
  defineGitCommand,
  type WorkspaceFs,
} from "@cloudflare/computer/backends/worker-shell";
import { createGitClient } from "@cloudflare/computer/git";
import {
  DEVSPACE_SETUP_SKILL_CONTENT,
  HEAVY_BINARY_NAMES,
  applyEdits,
  computeWorkspaceDiff,
  detectRepoSetupState,
  formatHeavyBinaryRedirect,
  formatReadOutput,
  normalizeWorkspacePath,
  type EditBlock,
  type WorkspaceDiffSummary,
  type WorkspaceMetadata,
} from "@devspace/core";
import { createGitHubGateway, type GitHubGateway } from "@devspace/github";
import { Effect } from "effect";
import { Bash, defineCommand, type Command, type IFileSystem } from "just-bash";
import { z } from "zod";
import type { WorkerEnv } from "./env.ts";
import { VIRTUAL_SETUP_SKILL_PATH } from "./workspace-engine.ts";

const WORKSPACE_DIR = "/workspace";

const OpenRequestSchema = z.object({
  workspaceId: z.string().min(1),
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  repo: z.string().min(1),
  ref: z.string().optional(),
  branch: z.string().optional(),
  task: z.string().optional(),
  githubToken: z.string().min(1),
  githubLogin: z.string().optional(),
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

function createRedirectCommands(): Command[] {
  const commands: Command[] = [];

  for (const binaryName of HEAVY_BINARY_NAMES) {
    commands.push(
      defineCommand(binaryName, async (args) => ({
        stdout: "",
        stderr: `${formatHeavyBinaryRedirect(binaryName, args)}\n`,
        exitCode: 127,
      })),
    );
  }

  return commands;
}

export class WorkspaceDO extends DurableObject<WorkerEnv> {
  private readonly computer: Workspace;
  private metadata: WorkspaceMetadata | null = null;
  private initialized = false;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.computer = new Workspace({
      storage: ctx.storage,
      git: createGitClient(),
      defaultGitIdentity: {
        name: "DevSpace Agent",
        email: "devspace@wyomlabs.com",
      },
    });
  }

  private ensureMetaLoaded(): void {
    if (this.initialized) {
      return;
    }

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS devspace_meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devspace_base_files (
        path TEXT PRIMARY KEY NOT NULL,
        content TEXT NOT NULL
      );
    `);

    const rows = this.ctx.storage.sql
      .exec("SELECT value FROM devspace_meta WHERE key = 'metadata'")
      .toArray();

    const first = rows[0];

    if (first && first.value !== undefined && String(first.value).length > 0) {
      // SAFETY: devspace_meta stores JSON-serialized WorkspaceMetadata written exclusively by saveMetadata.
      this.metadata = JSON.parse(String(first.value)) as WorkspaceMetadata;
    }

    this.initialized = true;
  }

  private saveMetadata(meta: WorkspaceMetadata): void {
    this.metadata = meta;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO devspace_meta (key, value) VALUES ('metadata', ?)",
      JSON.stringify(meta),
    );
  }

  private saveBaseSnapshot(files: ReadonlyMap<string, string>): void {
    this.ctx.storage.sql.exec("DELETE FROM devspace_base_files");

    for (const [path, content] of files.entries()) {
      this.ctx.storage.sql.exec(
        "INSERT INTO devspace_base_files (path, content) VALUES (?, ?)",
        path,
        content,
      );
    }
  }

  private loadBaseSnapshot(): Map<string, string> {
    const map = new Map<string, string>();

    for (const row of this.ctx.storage.sql.exec("SELECT path, content FROM devspace_base_files").toArray()) {
      map.set(String(row.path ?? ""), String(row.content ?? ""));
    }

    return map;
  }

  private async fsStatOrNull(path: string) {
    try {
      return await this.computer.fs.stat(path);
    } catch {
      return null;
    }
  }

  private async fsLstatOrNull(path: string) {
    try {
      return await this.computer.fs.lstat(path);
    } catch {
      return null;
    }
  }

  private async fsExists(path: string): Promise<boolean> {
    return (await this.fsStatOrNull(path)) !== null;
  }

  private createJustBashFs(): IFileSystem {
    const rawFs = this.computer.fs;

    const workspaceFs: WorkspaceFs = {
      readFile: rawFs.readFile.bind(rawFs),
      exists: (path) => this.fsExists(path),
      stat: rawFs.stat.bind(rawFs),
      statOrNull: (path) => this.fsStatOrNull(path),
      lstat: rawFs.lstat.bind(rawFs),
      lstatOrNull: (path) => this.fsLstatOrNull(path),
      readdir: rawFs.readdir.bind(rawFs),
      find: rawFs.find.bind(rawFs),
      ls: rawFs.ls.bind(rawFs),
      grep: rawFs.grep.bind(rawFs),
      readlink: rawFs.readlink.bind(rawFs),
      writeFile: rawFs.writeFile.bind(rawFs),
      mkdir: rawFs.mkdir.bind(rawFs),
      rm: rawFs.rm.bind(rawFs),
      chmod: rawFs.chmod.bind(rawFs),
      symlink: rawFs.symlink.bind(rawFs),
      rename: rawFs.rename.bind(rawFs),
    };

    const adapter = new WorkspaceFsAdapter(workspaceFs);

    return {
      readFile: (path, _options) => adapter.readFile(path, "utf8"),
      readFileBuffer: (path) => adapter.readFileBuffer(path),
      writeFile: (path, content, _options) => adapter.writeFile(path, content),
      appendFile: (path, content, _options) => adapter.appendFile(path, content),
      exists: (path) => adapter.exists(path),
      stat: (path) => adapter.stat(path),
      lstat: (path) => adapter.lstat(path),
      mkdir: (path, options) => adapter.mkdir(path, options),
      readdir: (path) => adapter.readdir(path),
      readdirWithFileTypes: (path) => adapter.readdirWithFileTypes(path),
      rm: (path, options) => adapter.rm(path, options),
      cp: (src, dest, options) => adapter.cp(src, dest, options),
      mv: (src, dest) => adapter.mv(src, dest),
      resolvePath: (base, path) => adapter.resolvePath(base, path),
      getAllPaths: () => adapter.getAllPaths(),
      chmod: (path, mode) => adapter.chmod(path, mode),
      symlink: (target, linkPath) => adapter.symlink(target, linkPath),
      link: (existingPath, newPath) => adapter.link(existingPath, newPath),
      readlink: (path) => adapter.readlink(path),
      realpath: (path) => adapter.realpath(path),
      utimes: (path, atime, mtime) => adapter.utimes(path, atime, mtime),
    };
  }

  private async readWorkingTreeFiles(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const paths = await this.computer.fs.ls(WORKSPACE_DIR);

    for (const fullPath of paths) {
      if (!fullPath.startsWith(`${WORKSPACE_DIR}/`)) {
        continue;
      }

      const relPath = fullPath.slice(`${WORKSPACE_DIR}/`.length);

      if (relPath.length === 0 || relPath === ".git" || relPath.startsWith(".git/")) {
        continue;
      }

      const stat = await this.fsStatOrNull(fullPath);

      if (!stat || !stat.isFile) {
        continue;
      }

      try {
        const content = await this.computer.fs.readFile(fullPath, "utf8");
        files.set(relPath, content);
      } catch {
        // Skip binary/unreadable entries.
      }
    }

    return files;
  }

  private async computeDiffSummary(): Promise<WorkspaceDiffSummary> {
    if (!this.metadata) {
      throw new Error("Workspace is not hydrated.");
    }

    const baseFiles = this.loadBaseSnapshot();
    const currentFiles = await this.readWorkingTreeFiles();

    return computeWorkspaceDiff({
      workspaceId: this.metadata.workspaceId,
      repo: this.metadata.repo,
      baseRef: this.metadata.baseRef,
      baseSha: this.metadata.baseSha,
      baseFiles,
      currentFiles,
    });
  }

  private async listTopLevelEntries(): Promise<ReadonlyArray<string>> {
    const entries = await this.computer.fs.readdir(WORKSPACE_DIR);
    const names: string[] = [];

    for (const entry of entries) {
      if (entry.name === ".git") {
        continue;
      }

      names.push(entry.isDirectory ? `${entry.name}/` : entry.name);
    }

    return names.sort();
  }

  private async readAgentsFile(): Promise<string | null> {
    for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
      const fullPath = `${WORKSPACE_DIR}/${candidate}`;

      if (await this.fsExists(fullPath)) {
        return this.computer.fs.readFile(fullPath, "utf8");
      }
    }

    return null;
  }

  private buildCustomCommands(github: GitHubGateway | null, githubToken?: string): Command[] {
    const meta = this.metadata;

    if (!meta) {
      return createRedirectCommands();
    }

    const rawGitCmd = defineGitCommand(this.computer);

    const gitCommand = defineCommand("git", async (args, bashCtx) => {
      if (args[0] === "push" && githubToken) {
        try {
          const currentBranch = (await this.computer.git.currentBranch({ dir: WORKSPACE_DIR })) ?? meta.branchName;
          const force = args.includes("--force") || args.includes("-f");
          await this.computer.git.push({
            dir: WORKSPACE_DIR,
            remote: "origin",
            ref: currentBranch,
            remoteRef: currentBranch,
            force,
            onAuth: () => ({ username: "x-access-token", password: githubToken }),
          });

          return {
            stdout: `Pushed branch ${currentBranch} to origin/${currentBranch}\n`,
            stderr: "",
            exitCode: 0,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);

          return { stdout: "", stderr: `git push failed: ${message}\n`, exitCode: 1 };
        }
      }

      if ("execute" in rawGitCmd) {
        return rawGitCmd.execute(args, bashCtx);
      }

      const loaded = await rawGitCmd.load();

      return loaded.execute(args, bashCtx);
    });

    const rgCommand = defineCommand("rg", async (args) => {
      let ignoreCase = false;
      let filesOnly = false;
      let listFiles = false;
      let fixedStrings = false;
      const positionals: string[] = [];

      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index] ?? "";

        if (arg === "-i" || arg === "--ignore-case") {
          ignoreCase = true;
        } else if (arg === "-l" || arg === "--files-with-matches") {
          filesOnly = true;
        } else if (arg === "--files") {
          listFiles = true;
        } else if (arg === "-F" || arg === "--fixed-strings") {
          fixedStrings = true;
        } else if (arg === "-n" || arg === "--line-number" || arg === "--no-heading") {
          continue;
        } else if ((arg === "-g" || arg === "--glob" || arg === "-t" || arg === "--type") && index + 1 < args.length) {
          index += 1;
        } else if (!arg.startsWith("-")) {
          positionals.push(arg);
        }
      }

      const files = await this.readWorkingTreeFiles();
      const sortedPaths = Array.from(files.keys()).sort();

      if (listFiles) {
        const prefix = positionals[0]?.replace(/^\.\/?/, "") ?? "";
        const matched: string[] = [];

        for (const filePath of sortedPaths) {
          if (prefix.length === 0 || filePath.startsWith(prefix)) {
            matched.push(filePath);
          }
        }

        return { stdout: matched.length > 0 ? `${matched.join("\n")}\n` : "", stderr: "", exitCode: 0 };
      }

      const pattern = positionals[0];

      if (!pattern) {
        return { stdout: "", stderr: "Usage: rg [options] <pattern> [path]\n", exitCode: 2 };
      }

      const pathFilter = positionals[1]?.replace(/^\.\/?/, "") ?? "";
      let regex: RegExp;

      try {
        const escaped = fixedStrings ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
        regex = new RegExp(escaped, ignoreCase ? "i" : "");
      } catch {
        return { stdout: "", stderr: `rg: invalid regex pattern "${pattern}"\n`, exitCode: 2 };
      }

      const matches: string[] = [];

      for (const filePath of sortedPaths) {
        if (pathFilter.length > 0 && !filePath.startsWith(pathFilter)) {
          continue;
        }

        const content = files.get(filePath) ?? "";
        const lines = content.split("\n");

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
          const line = lines[lineIdx] ?? "";

          if (regex.test(line)) {
            if (filesOnly) {
              matches.push(filePath);
              break;
            }

            matches.push(`${filePath}:${lineIdx + 1}:${line}`);

            if (matches.length >= 200) {
              break;
            }
          }
        }

        if (matches.length >= 200) {
          break;
        }
      }

      return {
        stdout: matches.length > 0 ? `${matches.join("\n")}\n` : "",
        stderr: "",
        exitCode: matches.length > 0 ? 0 : 1,
      };
    });

    const nlCommand = defineCommand("nl", async (args, bashCtx) => {
      const fileArgs: string[] = [];

      for (const arg of args) {
        if (!arg.startsWith("-")) {
          fileArgs.push(arg);
        }
      }

      let sourceText = "";

      if (fileArgs.length === 0) {
        sourceText = String(bashCtx.stdin);
      } else {
        const target = (fileArgs[0] ?? "").replace(/^\.\/?/, "");
        const fullPath = `${WORKSPACE_DIR}/${target}`;

        if (!(await this.fsExists(fullPath))) {
          return { stdout: "", stderr: `nl: ${target}: No such file\n`, exitCode: 1 };
        }

        sourceText = await this.computer.fs.readFile(fullPath, "utf8");
      }

      const lines = sourceText.split("\n");
      const numbered: string[] = [];

      for (let index = 0; index < lines.length; index += 1) {
        numbered.push(`${String(index + 1).padStart(6, " ")}\t${lines[index] ?? ""}`);
      }

      return { stdout: `${numbered.join("\n")}\n`, stderr: "", exitCode: 0 };
    });

    const ghCommand = defineCommand("gh", async (args, bashCtx) => {
      if (!github) {
        return {
          stdout: "",
          stderr: "gh requires an authenticated GitHub token on the DevSpace host.\n",
          exitCode: 1,
        };
      }

      const branch = (await this.computer.git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ?? meta.branchName;

      const result = await Effect.runPromiseExit(
        github.executeGh({
          args,
          repo: meta.repo,
          branch,
          baseRef: meta.baseRef,
          stdin: String(bashCtx.stdin),
        }),
      );

      if (result._tag === "Failure") {
        return { stdout: "", stderr: `gh failed: ${String(result.cause)}\n`, exitCode: 1 };
      }

      return result.value;
    });

    const devspaceCommand = defineCommand("devspace", async (args) => {
      const subcommand = args[0] ?? "status";
      const diff = await this.computeDiffSummary();
      const branch = (await this.computer.git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ?? meta.branchName;

      if (subcommand === "status") {
        const lines = [
          `workspace: ${meta.workspaceId}`,
          `repo: ${meta.repo}`,
          `base: ${meta.baseRef} (${meta.baseSha.slice(0, 8)})`,
          `branch: ${branch}`,
          `dirty_files: ${diff.files.length} (+${diff.totalAdditions} -${diff.totalDeletions})`,
          `ci_workflow: ${meta.setupState.hasDevspaceWorkflow ? ".github/workflows/devspace-verify.yml (configured)" : "not configured (use devspace-setup skill)"}`,
        ];

        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }

      if (subcommand === "verify") {
        if (!github) {
          return {
            stdout: "",
            stderr: "devspace verify requires an authenticated GitHub token on the DevSpace host.\n",
            exitCode: 1,
          };
        }

        const resumeIdx = args.indexOf("--resume");
        const waitIdx = args.indexOf("--wait");
        const waitSeconds = waitIdx !== -1 ? Number(args[waitIdx + 1] ?? "20") : 20;
        const boundedWait = Number.isFinite(waitSeconds) ? Math.max(0, Math.min(25, waitSeconds)) : 20;

        if (resumeIdx !== -1) {
          const runId = args[resumeIdx + 1] ?? "";

          if (runId.length === 0) {
            return { stdout: "", stderr: "Usage: devspace verify --resume <run_id>\n", exitCode: 1 };
          }

          const polled = await Effect.runPromiseExit(github.pollVerifyRun(meta.repo, runId, boundedWait));

          if (polled._tag === "Failure") {
            return { stdout: "", stderr: `devspace verify --resume failed: ${String(polled.cause)}\n`, exitCode: 1 };
          }

          const run = polled.value;

          const lines = [
            `verify: ${run.status} (run ${run.runId}, ${run.elapsedSeconds}s)`,
            run.summary,
            run.htmlUrl ? `url: ${run.htmlUrl}` : "",
            run.distilledLog ? `\n${run.distilledLog}` : "",
          ].filter((line) => line.length > 0);

          return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: run.status === "failed" ? 1 : 0 };
        }

        const targetArg = args[1] && !args[1].startsWith("-") ? args[1] : "all";
        const shadowRef = `devspace/${meta.workspaceId}`;
        const currentFiles = await this.readWorkingTreeFiles();

        const pushResult = await Effect.runPromiseExit(
          github.pushChangesToRef({
            repo: meta.repo,
            baseSha: meta.baseSha,
            targetRef: shadowRef,
            changes: diff.files,
            currentFiles,
            commitMessage: `devspace verify (${targetArg})`,
            force: true,
          }),
        );

        if (pushResult._tag === "Failure") {
          return {
            stdout: "",
            stderr: `Failed to push shadow ref ${shadowRef}: ${String(pushResult.cause)}\n`,
            exitCode: 1,
          };
        }

        const verifyResult = await Effect.runPromiseExit(
          github.verifyShadowRef({
            repo: meta.repo,
            shadowRef,
            commitSha: pushResult.value.commitSha,
            target: targetArg,
            hasDevspaceWorkflow: meta.setupState.hasDevspaceWorkflow,
            waitSeconds: boundedWait,
          }),
        );

        if (verifyResult._tag === "Failure") {
          return {
            stdout: "",
            stderr: `devspace verify dispatch failed: ${String(verifyResult.cause)}\n`,
            exitCode: 1,
          };
        }

        const run = verifyResult.value;

        const lines = [
          `verify: ${run.status} | ref=${run.shadowRef} | sha=${run.commitSha.slice(0, 8)} | run=${run.runId}`,
          run.summary,
          run.htmlUrl ? `url: ${run.htmlUrl}` : "",
          run.distilledLog ? `\n${run.distilledLog}` : "",
        ].filter((line) => line.length > 0);

        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: run.status === "failed" ? 1 : 0 };
      }

      return {
        stdout: "",
        stderr: "Usage: devspace status | devspace verify [target] [--wait 20] | devspace verify --resume <run_id>\n",
        exitCode: 1,
      };
    });

    return [gitCommand, rgCommand, nlCommand, ghCommand, devspaceCommand, ...createRedirectCommands()];
  }

  private assertOrgOwnership(request: Request): Response | null {
    const callerOrgId = request.headers.get("x-devspace-org-id");

    if (callerOrgId && this.metadata && this.metadata.organizationId !== callerOrgId) {
      return Response.json(
        { error: "Forbidden: workspace belongs to a different organization." },
        { status: 403 },
      );
    }

    return null;
  }

  public override async fetch(request: Request): Promise<Response> {
    this.ensureMetaLoaded();
    const url = new URL(request.url);

    try {
      if (url.pathname === "/open" && request.method === "POST") {
        const body = OpenRequestSchema.parse(await request.json());

        if (this.metadata && this.metadata.repo === body.repo) {
          if (this.metadata.organizationId !== body.organizationId) {
            return Response.json(
              { error: "Forbidden: workspace belongs to a different organization." },
              { status: 403 },
            );
          }

          return Response.json({
            resumed: true,
            metadata: this.metadata,
            topLevel: await this.listTopLevelEntries(),
            agentsContent: await this.readAgentsFile(),
            diff: await this.computeDiffSummary(),
          });
        }

        await this.computer.fs.mkdir(WORKSPACE_DIR, { recursive: true });
        const targetBranch = body.branch?.trim() || `devspace/${body.workspaceId}`;
        let baseRef = body.ref?.trim() || "main";
        let baseSha = "";
        let hydratedFiles = new Map<string, string>();
        let skippedFilesCount = 0;

        try {
          await this.computer.git.clone({
            url: `https://github.com/${body.repo}.git`,
            dir: WORKSPACE_DIR,
            ref: body.ref?.trim() || undefined,
            depth: 1,
            singleBranch: true,
            headers: {
              Authorization: `Basic ${btoa(`x-access-token:${body.githubToken}`)}`,
            },
          });
          baseRef = (await this.computer.git.currentBranch({ dir: WORKSPACE_DIR })) ?? baseRef;
          baseSha = await this.computer.git.revParse({ dir: WORKSPACE_DIR, ref: "HEAD" });

          if (targetBranch !== baseRef) {
            await this.computer.git.branch({
              dir: WORKSPACE_DIR,
              name: targetBranch,
              checkout: true,
              force: true,
            });
          }

          hydratedFiles = await this.readWorkingTreeFiles();
        } catch {
          const github = createGitHubGateway(body.githubToken);
          const snapshot = await Effect.runPromise(github.hydrateRepo(body.repo, body.ref));
          baseRef = snapshot.baseRef;
          baseSha = snapshot.baseSha;
          skippedFilesCount = snapshot.skippedFilesCount;
          hydratedFiles = new Map(snapshot.files);

          for (const [relPath, content] of hydratedFiles.entries()) {
            const fullPath = `${WORKSPACE_DIR}/${relPath}`;
            const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));

            if (parentDir.length > 0) {
              await this.computer.fs.mkdir(parentDir, { recursive: true });
            }

            await this.computer.fs.writeFile(fullPath, content);
          }

          await this.computer.git.init({ dir: WORKSPACE_DIR, defaultBranch: targetBranch });
        }

        const now = new Date().toISOString();

        const metadata: WorkspaceMetadata = {
          workspaceId: body.workspaceId,
          organizationId: body.organizationId,
          userId: body.userId,
          repo: body.repo,
          baseRef,
          baseSha,
          branchName: targetBranch,
          task: body.task,
          createdAt: now,
          updatedAt: now,
          setupState: detectRepoSetupState(Array.from(hydratedFiles.keys())),
        };

        this.saveMetadata(metadata);
        this.saveBaseSnapshot(hydratedFiles);

        return Response.json({
          resumed: false,
          metadata,
          hydratedFileCount: hydratedFiles.size,
          skippedFilesCount,
          topLevel: await this.listTopLevelEntries(),
          agentsContent: await this.readAgentsFile(),
          diff: await this.computeDiffSummary(),
        });
      }

      if (!this.metadata) {
        return Response.json({ error: "Workspace is not hydrated. Call open_workspace first." }, { status: 404 });
      }

      const forbidden = this.assertOrgOwnership(request);

      if (forbidden) {
        return forbidden;
      }

      if (url.pathname === "/read" && request.method === "POST") {
        const body = ReadRequestSchema.parse(await request.json());
        const normalized = await Effect.runPromise(normalizeWorkspacePath(body.path));

        if (normalized === VIRTUAL_SETUP_SKILL_PATH) {
          return Response.json({
            content: formatReadOutput(DEVSPACE_SETUP_SKILL_CONTENT, body.offset, body.limit),
          });
        }

        const fullPath = `${WORKSPACE_DIR}/${normalized}`;

        if (!(await this.fsExists(fullPath))) {
          return Response.json({ error: `File not found in workspace: "${normalized}"` }, { status: 404 });
        }

        const raw = await this.computer.fs.readFile(fullPath, "utf8");

        return Response.json({ content: formatReadOutput(raw, body.offset, body.limit) });
      }

      if (url.pathname === "/write" && request.method === "POST") {
        const body = WriteRequestSchema.parse(await request.json());
        const normalized = await Effect.runPromise(normalizeWorkspacePath(body.path));
        const fullPath = `${WORKSPACE_DIR}/${normalized}`;
        const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));

        if (parentDir.length > 0) {
          await this.computer.fs.mkdir(parentDir, { recursive: true });
        }

        await this.computer.fs.writeFile(fullPath, body.content);
        this.saveMetadata({ ...this.metadata, updatedAt: new Date().toISOString() });

        return Response.json({ path: normalized, bytes: body.content.length });
      }

      if (url.pathname === "/edit" && request.method === "POST") {
        const body = EditRequestSchema.parse(await request.json());
        const normalized = await Effect.runPromise(normalizeWorkspacePath(body.path));
        const fullPath = `${WORKSPACE_DIR}/${normalized}`;

        if (!(await this.fsExists(fullPath))) {
          return Response.json({ error: `Cannot edit "${normalized}": file does not exist.` }, { status: 404 });
        }

        const existing = await this.computer.fs.readFile(fullPath, "utf8");
        const edits: ReadonlyArray<EditBlock> = body.edits;
        const updated = await Effect.runPromise(applyEdits(normalized, existing, edits));
        await this.computer.fs.writeFile(fullPath, updated);
        this.saveMetadata({ ...this.metadata, updatedAt: new Date().toISOString() });

        return Response.json({ path: normalized, appliedCount: edits.length });
      }

      if (url.pathname === "/bash" && request.method === "POST") {
        const body = BashRequestSchema.parse(await request.json());
        const github = body.githubToken ? createGitHubGateway(body.githubToken) : null;

        const bash = new Bash({
          fs: this.createJustBashFs(),
          cwd: WORKSPACE_DIR,
          customCommands: this.buildCustomCommands(github, body.githubToken),
          env: {
            HOME: WORKSPACE_DIR,
            PWD: WORKSPACE_DIR,
            DEVSPACE_EDGE_VFS: "1",
          },
        });

        const result = await bash.exec(body.command);

        const branch =
          (await this.computer.git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ??
          this.metadata.branchName;

        this.saveMetadata({
          ...this.metadata,
          branchName: branch,
          updatedAt: new Date().toISOString(),
        });

        return Response.json({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        });
      }

      if (url.pathname === "/diff" && request.method === "GET") {
        return Response.json(await this.computeDiffSummary());
      }

      if (url.pathname === "/status" && request.method === "GET") {
        return Response.json({
          metadata: this.metadata,
          diff: await this.computeDiffSummary(),
        });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      return Response.json({ error: message }, { status: 400 });
    }
  }
}
