import { DurableObject } from "cloudflare:workers";
import { Workspace } from "@cloudflare/computer";
import {
  WorkspaceFsAdapter,
  defineGitCommand,
  type WorkspaceFs,
} from "@cloudflare/computer/backends/worker-shell";
import { createGitClient } from "@cloudflare/computer/git";
import {
  ALARM_RESCHEDULE_MIN_DELTA_MS,
  DEFAULT_WORKSPACE_IDLE_TTL_MS,
  DEVSPACE_SETUP_SKILL_CONTENT,
  HEAVY_BINARY_NAMES,
  MAX_DIRTY_FILES,
  MAX_HYDRATED_FILES,
  MAX_HYDRATED_TOTAL_BYTES,
  MAX_RG_MATCHES,
  MAX_VERIFY_DIRTY_FILES,
  MAX_WORKSPACE_DB_BYTES,
  MAX_WORKSPACE_FILE_BYTES,
  DEVSPACE_VERIFY_WORKFLOW_PATH,
  VERIFY_SHADOW_REF_PREFIX,
  VIRTUAL_SETUP_SKILL_PATH,
  applyEdits,
  computeDirtyWorkspaceDiff,
  detectRepoSetupState,
  formatHeavyBinaryRedirect,
  formatReadOutput,
  normalizeWorkspacePath,
  type DirtyFileSnapshot,
  type WorkspaceDiffSummary,
  type WorkspaceMetadata,
} from "@devspace/core";
import { createDb, workspace } from "@devspace/db";
import { createGitHubGateway, isPullRequestCreate, unsupportedGhForm, type GitHubGateway } from "@devspace/github";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Bash, defineCommand, type Command, type IFileSystem } from "just-bash";
import type { WorkerEnv } from "./env.ts";
import { cleanupShadowBranch } from "./shadow-branch.ts";
import { VERIFY_USAGE } from "./verify-args.ts";
import { unsupportedGitForm } from "./git-guidance.ts";
import { runRg } from "./rg-shim.ts";
import { logCostEvent, toLabel, type CallSignal } from "./telemetry.ts";
import type {
  DestroyWorkspaceRpcResult,
  DiffRpcResult,
  EditFileRpcInput,
  EditFileRpcResult,
  ExecBashRpcInput,
  ExecBashRpcResult,
  HydrateSnapshotRpcInput,
  MetadataRpcResult,
  OpenWorkspaceRpcInput,
  OpenWorkspaceRpcResult,
  ReadFileRpcInput,
  ReadFileRpcResult,
  RpcErrorResult,
  SerializedWorkspaceFile,
  VerifyPayloadRpcResult,
  WorkspaceStatusRpcResult,
  WriteFileRpcInput,
  WriteFileRpcResult,
} from "./workspace-rpc.ts";

const WORKSPACE_DIR = "/workspace";
const SCHEMA_VERSION = 1;

const GIT_WORKTREE_MUTATING_SUBCOMMANDS = new Set([
  "checkout",
  "switch",
  "restore",
  "reset",
  "clean",
  "merge",
  "pull",
  "stash",
  "rm",
]);

const GIT_BRANCH_MUTATING_SUBCOMMANDS = new Set(["checkout", "switch", "branch", "init", "clone"]);

type DirtyBaselineRow = {
  readonly path: string;
  readonly existed: number;
  readonly base_content: string | null;
};

function createRedirectCommands(onSignal: (signal: CallSignal) => void): Command[] {
  const commands: Command[] = [];

  for (const binaryName of HEAVY_BINARY_NAMES) {
    commands.push(
      defineCommand(binaryName, async (args) => {
        onSignal({ kind: "machine_needed", binary: binaryName });

        return { stdout: "", stderr: `${formatHeavyBinaryRedirect(binaryName, args)}\n`, exitCode: 127 };
      }),
    );
  }

  return commands;
}

/**
 * just-bash's fixed answer for a name it cannot resolve to a command. A path
 * (`./run.sh`) fails differently, as "No such file or directory", and stays an
 * ordinary error.
 */
const COMMAND_NOT_FOUND_LINE = /^bash: ([^\s/:]+): command not found$/gm;

/**
 * A binary the edge shell does not have is a command that needs a machine, listed
 * or not: give it the heavy-binary redirect and report it. Seen through stderr,
 * because just-bash offers no command-not-found hook; a step whose stderr is
 * redirected away is therefore not seen.
 */
function redirectMissingBinaries(stderr: string, onSignal: (signal: CallSignal) => void): string {
  return stderr.replace(COMMAND_NOT_FOUND_LINE, (_line, name: string) => {
    onSignal({ kind: "machine_needed", binary: toLabel(name) });

    return formatHeavyBinaryRedirect(name, []);
  });
}

function toWorkspaceRelativePath(fullPath: string): string | null {
  if (!fullPath.startsWith(`${WORKSPACE_DIR}/`)) {
    return null;
  }

  const relPath = fullPath.slice(`${WORKSPACE_DIR}/`.length).replace(/^\/+/, "");

  if (relPath.length === 0 || relPath === ".git" || relPath.startsWith(".git/")) {
    return null;
  }

  return relPath;
}

/**
 * just-bash carries stdin as a latin1 byte string. Its `decodeBytesToUtf8` is
 * missing from the worker bundle, so decode here.
 */
function utf8FromLatin1Bytes(latin1: string): string {
  return new TextDecoder().decode(Uint8Array.from(latin1, (char) => char.charCodeAt(0)));
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export class WorkspaceDO extends DurableObject<WorkerEnv> {
  private computer: Workspace | null = null;
  private metadata: WorkspaceMetadata | null = null;
  private metadataLoaded = false;
  private schemaReady = false;
  private openingPromise: Promise<OpenWorkspaceRpcResult> | null = null;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
  }

  private getComputer(): Workspace {
    if (!this.computer) {
      this.computer = new Workspace({
        storage: this.ctx.storage,
        git: createGitClient(),
        defaultGitIdentity: {
          name: "DevSpace Agent",
          email: "devspace@wyomlabs.com",
        },
      });
    }

    return this.computer;
  }

  private isAutonomousJobsEnabled(): boolean {
    return this.env.AUTONOMOUS_JOBS_ENABLED === "true";
  }

  private isKillSwitchActive(): boolean {
    return this.env.DEVSPACE_KILL_SWITCH === "true";
  }

  private getIdleTtlMs(): number {
    const parsed = Number(this.env.WORKSPACE_IDLE_TTL_MS ?? "");

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }

    return DEFAULT_WORKSPACE_IDLE_TTL_MS;
  }

  /**
   * Read-only metadata probe. Checks sqlite_master first so a request for a
   * nonexistent workspace allocates zero SQLite tables and writes zero rows.
   */
  private loadExistingMetadata(): WorkspaceMetadata | null {
    if (this.metadataLoaded) {
      return this.metadata;
    }

    const tableRows = this.ctx.storage.sql
      .exec<{ readonly name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'devspace_meta'",
      )
      .toArray();

    if (tableRows.length === 0) {
      this.metadata = null;
      this.metadataLoaded = true;

      return null;
    }

    const rows = this.ctx.storage.sql
      .exec<{ readonly value: string }>(
        "SELECT value FROM devspace_meta WHERE key = 'metadata'",
      )
      .toArray();

    const first = rows[0];

    if (first && first.value.length > 0) {
      // SAFETY: devspace_meta stores JSON-serialized WorkspaceMetadata written exclusively by persistMetadata.
      this.metadata = JSON.parse(first.value) as WorkspaceMetadata;
      this.schemaReady = true;
    } else {
      this.metadata = null;
    }

    this.metadataLoaded = true;

    return this.metadata;
  }

  private ensureSchema(): void {
    if (this.schemaReady) {
      return;
    }

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
          id INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);

      const currentVersion = this.ctx.storage.sql
        .exec<{ readonly version: number }>(
          "SELECT COALESCE(MAX(id), 0) as version FROM _sql_schema_migrations",
        )
        .one().version;

      if (currentVersion < SCHEMA_VERSION) {
        this.ctx.storage.sql.exec(`
          CREATE TABLE IF NOT EXISTS devspace_meta (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS devspace_dirty_baselines (
            path TEXT PRIMARY KEY NOT NULL,
            existed INTEGER NOT NULL,
            base_content TEXT
          );
          DROP TABLE IF EXISTS devspace_base_files;
        `);
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO _sql_schema_migrations (id) VALUES (?)",
          SCHEMA_VERSION,
        );
      }
    });

    this.schemaReady = true;
  }

  /** Persist to SQLite first, then update in-memory cache. */
  private persistMetadata(meta: WorkspaceMetadata): void {
    this.ensureSchema();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO devspace_meta (key, value) VALUES ('metadata', ?)",
      JSON.stringify(meta),
    );
    this.metadata = meta;
    this.metadataLoaded = true;
  }

  private requireAuthorizedMetadata(
    organizationId: string,
  ): WorkspaceMetadata | RpcErrorResult {
    const meta = this.loadExistingMetadata();

    if (!meta || meta.status === "expired") {
      return {
        ok: false,
        status: 404,
        error: "Workspace is not hydrated. Call open_workspace first.",
      };
    }

    if (meta.status === "hydrating") {
      return {
        ok: false,
        status: 409,
        error: "Workspace is currently hydrating. Retry shortly.",
      };
    }

    if (meta.organizationId !== organizationId) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden: workspace belongs to a different organization.",
      };
    }

    return meta;
  }

  private async runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutationTail;
    let release!: () => void;

    this.mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;

    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async scheduleIdleExpiryIfEnabled(expiresAtMs: number): Promise<string | null> {
    if (!this.isAutonomousJobsEnabled()) {
      return null;
    }

    const existing = await this.ctx.storage.getAlarm();

    if (existing !== null && Math.abs(expiresAtMs - existing) < ALARM_RESCHEDULE_MIN_DELTA_MS) {
      return new Date(existing).toISOString();
    }

    await this.ctx.storage.setAlarm(expiresAtMs);

    return new Date(expiresAtMs).toISOString();
  }

  private async touchWorkspaceActivity(
    meta: WorkspaceMetadata,
    branchName?: string,
  ): Promise<WorkspaceMetadata> {
    const nowMs = Date.now();
    const nextExpiresAtMs = nowMs + this.getIdleTtlMs();

    const updated: WorkspaceMetadata = {
      ...meta,
      branchName: branchName ?? meta.branchName,
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nextExpiresAtMs).toISOString(),
    };

    this.persistMetadata(updated);
    await this.scheduleIdleExpiryIfEnabled(nextExpiresAtMs);

    return updated;
  }

  private async wipeStorageCompletely(): Promise<void> {
    this.metadata = null;
    this.metadataLoaded = false;
    this.schemaReady = false;
    this.computer = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private async fsStatOrNull(path: string) {
    try {
      return await this.getComputer().fs.stat(path);
    } catch {
      return null;
    }
  }

  private async fsLstatOrNull(path: string) {
    try {
      return await this.getComputer().fs.lstat(path);
    } catch {
      return null;
    }
  }

  private async fsExists(path: string): Promise<boolean> {
    return (await this.fsStatOrNull(path)) !== null;
  }

  /**
   * Copy-on-write baseline capture: stores the pre-mutation content of a file
   * at most once. Clean repos store zero baseline rows and diffs stay O(D).
   */
  private async captureBaselineIfFirstTouch(relPath: string): Promise<void> {
    this.ensureSchema();

    const existing = this.ctx.storage.sql
      .exec<{ readonly path: string }>(
        "SELECT path FROM devspace_dirty_baselines WHERE path = ?",
        relPath,
      )
      .toArray();

    if (existing.length > 0) {
      return;
    }

    const dirtyCount = this.ctx.storage.sql
      .exec<{ readonly count: number }>(
        "SELECT COUNT(*) as count FROM devspace_dirty_baselines",
      )
      .one().count;

    if (dirtyCount >= MAX_DIRTY_FILES) {
      throw new Error(
        `Dirty file limit reached (${MAX_DIRTY_FILES} files). Commit, verify, or open a fresh workspace.`,
      );
    }

    const fullPath = `${WORKSPACE_DIR}/${relPath}`;
    const stat = await this.fsStatOrNull(fullPath);

    if (!stat || !stat.isFile) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO devspace_dirty_baselines (path, existed, base_content) VALUES (?, 0, NULL)",
        relPath,
      );

      return;
    }

    if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
      throw new Error(
        `File "${relPath}" (${stat.size} bytes) exceeds Edge VFS edit limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`,
      );
    }

    const content = await this.getComputer().fs.readFile(fullPath, "utf8");

    if (utf8ByteLength(content) > MAX_WORKSPACE_FILE_BYTES) {
      throw new Error(
        `File "${relPath}" exceeds Edge VFS single-file limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`,
      );
    }

    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO devspace_dirty_baselines (path, existed, base_content) VALUES (?, 1, ?)",
      relPath,
      content,
    );
  }

  private async captureBaselineForSubtree(fullPath: string): Promise<void> {
    const stat = await this.fsStatOrNull(fullPath);

    if (!stat) {
      const rel = toWorkspaceRelativePath(fullPath);

      if (rel) {
        await this.captureBaselineIfFirstTouch(rel);
      }

      return;
    }

    if (stat.isFile) {
      const rel = toWorkspaceRelativePath(fullPath);

      if (rel) {
        await this.captureBaselineIfFirstTouch(rel);
      }

      return;
    }

    if (stat.isDirectory) {
      const descendants = await this.getComputer().fs.ls(fullPath);

      for (const descendant of descendants) {
        const rel = toWorkspaceRelativePath(descendant);

        if (rel) {
          await this.captureBaselineIfFirstTouch(rel);
        }
      }
    }
  }

  private async computeDiffSummary(meta: WorkspaceMetadata): Promise<{
    readonly diff: WorkspaceDiffSummary;
    readonly dirtyContents: Map<string, string>;
    readonly rowsRead: number;
  }> {
    this.ensureSchema();

    const cursor = this.ctx.storage.sql.exec<DirtyBaselineRow>(
      "SELECT path, existed, base_content FROM devspace_dirty_baselines ORDER BY path",
    );

    const rows = cursor.toArray();
    const rowsRead = cursor.rowsRead;
    const entries: DirtyFileSnapshot[] = [];
    const dirtyContents = new Map<string, string>();
    const revertedPaths: string[] = [];

    for (const row of rows) {
      const fullPath = `${WORKSPACE_DIR}/${row.path}`;
      const stat = await this.fsStatOrNull(fullPath);
      let currentContent: string | null = null;

      if (stat && stat.isFile) {
        currentContent = await this.getComputer().fs.readFile(fullPath, "utf8");
      }

      const existed = row.existed === 1;
      const before = existed ? (row.base_content ?? "") : null;

      if (before === currentContent) {
        revertedPaths.push(row.path);
        continue;
      }

      if (currentContent !== null) {
        dirtyContents.set(row.path, currentContent);
      }

      entries.push({
        path: row.path,
        existed,
        baseContent: row.base_content,
        currentContent,
      });
    }

    if (revertedPaths.length > 0) {
      this.ctx.storage.transactionSync(() => {
        for (const reverted of revertedPaths) {
          this.ctx.storage.sql.exec(
            "DELETE FROM devspace_dirty_baselines WHERE path = ?",
            reverted,
          );
        }
      });
    }

    const diff = computeDirtyWorkspaceDiff({
      workspaceId: meta.workspaceId,
      repo: meta.repo,
      baseRef: meta.baseRef,
      baseSha: meta.baseSha,
      entries,
    });

    return { diff, dirtyContents, rowsRead };
  }

  private async listTopLevelEntries(): Promise<ReadonlyArray<string>> {
    const entries = await this.getComputer().fs.readdir(WORKSPACE_DIR);
    const names: string[] = [];

    for (const entry of entries) {
      if (entry.name === ".git") {
        continue;
      }

      names.push(entry.isDirectory ? `${entry.name}/` : entry.name);
    }

    return names.sort();
  }

  private async readVerifyWorkflow(): Promise<string | null> {
    const fullPath = `${WORKSPACE_DIR}/${DEVSPACE_VERIFY_WORKFLOW_PATH}`;

    return (await this.fsExists(fullPath)) ? this.getComputer().fs.readFile(fullPath, "utf8") : null;
  }

  private async readAgentsFile(): Promise<string | null> {
    for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
      const fullPath = `${WORKSPACE_DIR}/${candidate}`;

      if (await this.fsExists(fullPath)) {
        return this.getComputer().fs.readFile(fullPath, "utf8");
      }
    }

    return null;
  }

  private createTrackingJustBashFs(onMutate: () => void): IFileSystem {
    const rawFs = this.getComputer().fs;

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

    const trackPath = async (targetPath: string): Promise<void> => {
      const rel = toWorkspaceRelativePath(targetPath);

      if (rel) {
        await this.captureBaselineIfFirstTouch(rel);
      }

      onMutate();
    };

    return {
      readFile: (path, _options) => adapter.readFile(path, "utf8"),
      readFileBuffer: (path) => adapter.readFileBuffer(path),
      writeFile: async (path, content, _options) => {
        const size = content instanceof Uint8Array ? content.byteLength : utf8ByteLength(content);

        if (size > MAX_WORKSPACE_FILE_BYTES) {
          throw new Error(`Write exceeds Edge VFS single-file limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`);
        }

        await trackPath(path);
        await adapter.writeFile(path, content);
      },
      appendFile: async (path, content, _options) => {
        await trackPath(path);
        await adapter.appendFile(path, content);
      },
      exists: (path) => adapter.exists(path),
      stat: (path) => adapter.stat(path),
      lstat: (path) => adapter.lstat(path),
      mkdir: async (path, options) => {
        onMutate();
        await adapter.mkdir(path, options);
      },
      readdir: (path) => adapter.readdir(path),
      readdirWithFileTypes: (path) => adapter.readdirWithFileTypes(path),
      rm: async (path, options) => {
        await this.captureBaselineForSubtree(path);
        onMutate();
        await adapter.rm(path, options);
      },
      cp: async (src, dest, options) => {
        await this.captureBaselineForSubtree(dest);
        onMutate();
        await adapter.cp(src, dest, options);
      },
      mv: async (src, dest) => {
        await this.captureBaselineForSubtree(src);
        await this.captureBaselineForSubtree(dest);
        onMutate();
        await adapter.mv(src, dest);
      },
      resolvePath: (base, path) => adapter.resolvePath(base, path),
      getAllPaths: () => adapter.getAllPaths(),
      chmod: (path, mode) => adapter.chmod(path, mode),
      symlink: async (target, linkPath) => {
        onMutate();
        await adapter.symlink(target, linkPath);
      },
      link: (existingPath, newPath) => adapter.link(existingPath, newPath),
      readlink: (path) => adapter.readlink(path),
      realpath: (path) => adapter.realpath(path),
      utimes: (path, atime, mtime) => adapter.utimes(path, atime, mtime),
    };
  }

  private buildCustomCommands(
    meta: WorkspaceMetadata,
    github: GitHubGateway | null,
    githubToken: string | undefined,
    onMutate: () => void,
    onBranchMaybeChanged: () => void,
    onSignal: (signal: CallSignal) => void,
  ): Command[] {
    const computer = this.getComputer();
    const rawGitCmd = defineGitCommand(computer);

    const gitCommand = defineCommand("git", async (args, bashCtx) => {
      const refusal = await unsupportedGitForm(args, {
        repo: meta.repo,
        baseRef: meta.baseRef,
        baseSha: meta.baseSha,
        isPath: (arg) => this.fsExists(arg.startsWith("/") ? arg : `${bashCtx.cwd}/${arg}`),
      });

      if (refusal) {
        onSignal({ kind: "unsupported", family: "git", form: refusal.form });

        return { stdout: "", stderr: `${refusal.message}\n`, exitCode: 1 };
      }

      const subcommand = args[0] ?? "";

      if (GIT_BRANCH_MUTATING_SUBCOMMANDS.has(subcommand)) {
        onBranchMaybeChanged();
      }

      if (GIT_WORKTREE_MUTATING_SUBCOMMANDS.has(subcommand)) {
        onMutate();
      }

      if (subcommand === "push" && githubToken) {
        try {
          const currentBranch =
            (await computer.git.currentBranch({ dir: WORKSPACE_DIR })) ?? meta.branchName;

          // devspace verify force-pushes there; work pushed under it would be overwritten.
          if (currentBranch.startsWith(VERIFY_SHADOW_REF_PREFIX)) {
            return {
              stdout: "",
              stderr: `git push refused: branches under ${VERIFY_SHADOW_REF_PREFIX} are reserved for devspace verify. Switch to another branch.\n`,
              exitCode: 1,
            };
          }

          const force = args.includes("--force") || args.includes("-f");

          await computer.git.push({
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

      const execResult =
        "execute" in rawGitCmd
          ? await rawGitCmd.execute(args, bashCtx)
          : await (await rawGitCmd.load()).execute(args, bashCtx);

      if (execResult.exitCode === 0 && GIT_WORKTREE_MUTATING_SUBCOMMANDS.has(subcommand)) {
        try {
          const statusEntries = await computer.git.status({ dir: WORKSPACE_DIR });

          for (const entry of statusEntries.slice(0, MAX_DIRTY_FILES)) {
            await this.captureBaselineIfFirstTouch(entry.path);
          }
        } catch {
          // Ignore status sync if repo was initialized without a commit.
        }
      }

      return execResult;
    });

    const rgCommand = defineCommand("rg", async (args, bashCtx) => {
      const result = await runRg(
        {
          kind: async (path) => {
            const stat = await this.fsStatOrNull(path);

            return stat === null ? null : stat.isDirectory ? "dir" : "file";
          },
          grep: (pattern, path, options) => computer.fs.grep(pattern, path, options),
          find: (directory, pattern, exclude, limit) => computer.fs.find(directory, pattern, { exclude, limit }),
        },
        { args, cwd: bashCtx.cwd, stdin: utf8FromLatin1Bytes(String(bashCtx.stdin)), maxMatches: MAX_RG_MATCHES },
      );

      if (result.unsupported) {
        onSignal({ kind: "unsupported", family: "rg", form: result.unsupported });
      }

      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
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

        sourceText = await computer.fs.readFile(fullPath, "utf8");
      }

      const lines = sourceText.split("\n");
      const numbered: string[] = [];

      for (let index = 0; index < lines.length; index += 1) {
        numbered.push(`${String(index + 1).padStart(6, " ")}\t${lines[index] ?? ""}`);
      }

      return { stdout: `${numbered.join("\n")}\n`, stderr: "", exitCode: 0 };
    });

    const ghCommand = defineCommand("gh", async (args, bashCtx) => {
      const refusal = unsupportedGhForm(args, meta.repo);

      if (refusal) {
        onSignal({ kind: "unsupported", family: "gh", form: refusal.form });

        return { stdout: "", stderr: `${refusal.message}\n`, exitCode: 1 };
      }

      if (!github) {
        return {
          stdout: "",
          stderr: "gh requires an authenticated GitHub token on the DevSpace host.\n",
          exitCode: 1,
        };
      }

      const branch =
        (await computer.git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ?? meta.branchName;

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

      if (result.value.exitCode === 0 && isPullRequestCreate(args)) {
        onSignal({ kind: "pull_request" });
      }

      return result.value;
    });

    const devspaceCommand = defineCommand("devspace", async (args) => {
      const subcommand = args[0] ?? "status";

      if (subcommand === "status") {
        const { diff } = await this.computeDiffSummary(meta);

        const branch =
          (await computer.git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ?? meta.branchName;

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
        return {
          stdout: "",
          stderr:
            "Run `devspace verify [target]`, `devspace verify --cmd \"<command>\"` or `devspace verify --resume <run_id>` as a standalone bash command (not inside a shell pipeline) so CI polling runs outside the Durable Object.\n",
          exitCode: 1,
        };
      }

      return {
        stdout: "",
        stderr: `${VERIFY_USAGE}\n`,
        exitCode: 1,
      };
    });

    return [gitCommand, rgCommand, nlCommand, ghCommand, devspaceCommand, ...createRedirectCommands(onSignal)];
  }

  public async open(input: OpenWorkspaceRpcInput): Promise<OpenWorkspaceRpcResult> {
    if (this.openingPromise) {
      return this.openingPromise;
    }

    const work = this.openInternal(input);
    this.openingPromise = work;

    try {
      return await work;
    } finally {
      if (this.openingPromise === work) {
        this.openingPromise = null;
      }
    }
  }

  private async openInternal(input: OpenWorkspaceRpcInput): Promise<OpenWorkspaceRpcResult> {
    const startedAt = Date.now();
    const existing = this.loadExistingMetadata();

    if (existing && existing.status !== "expired") {
      if (existing.organizationId !== input.organizationId) {
        return {
          ok: false,
          status: 403,
          error: "Forbidden: workspace belongs to a different organization.",
        };
      }

      if (existing.repo !== input.repo) {
        return {
          ok: false,
          status: 409,
          error: `Workspace ${input.workspaceId} is already bound to ${existing.repo}.`,
        };
      }

      if (existing.status === "ready" || existing.status === undefined) {
        const { diff } = await this.computeDiffSummary(existing);

        return {
          ok: true,
          resumed: true,
          metadata: existing,
          hydratedFileCount: 0,
          skippedFilesCount: 0,
          topLevel: await this.listTopLevelEntries(),
          agentsContent: await this.readAgentsFile(),
          diff,
        };
      }
    }

    if (this.isKillSwitchActive()) {
      return {
        ok: false,
        status: 503,
        error: "DevSpace workspace creation is temporarily disabled by circuit breaker.",
      };
    }

    this.ensureSchema();
    const computer = this.getComputer();
    const targetBranch = input.branch?.trim() || `devspace/${input.workspaceId}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + this.getIdleTtlMs();

    this.persistMetadata({
      workspaceId: input.workspaceId,
      organizationId: input.organizationId,
      userId: input.userId,
      repo: input.repo,
      baseRef: input.ref?.trim() || "main",
      baseSha: "",
      branchName: targetBranch,
      task: input.task,
      status: "hydrating",
      operationId: input.operationId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
      setupState: {
        hasDevspaceWorkflow: false,
        supportsVerifyCommand: false,
        hasDevspaceDevcontainer: false,
        hasAgentsFile: false,
        workflowPaths: [],
        agentsFiles: [],
      },
    });

    await computer.fs.mkdir(WORKSPACE_DIR, { recursive: true });

    try {
      await computer.git.clone({
        url: `https://github.com/${input.repo}.git`,
        dir: WORKSPACE_DIR,
        ref: input.ref?.trim() || undefined,
        depth: 1,
        singleBranch: true,
        headers: {
          Authorization: `Basic ${btoa(`x-access-token:${input.githubToken}`)}`,
        },
      });
    } catch {
      await this.wipeStorageCompletely();

      return {
        ok: true,
        needsApiHydration: true,
      };
    }

    const allPaths = await computer.fs.ls(WORKSPACE_DIR);
    const relativePaths: string[] = [];

    for (const fullPath of allPaths) {
      const rel = toWorkspaceRelativePath(fullPath);

      if (rel) {
        relativePaths.push(rel);
      }
    }

    const dbBytes = this.ctx.storage.sql.databaseSize;

    if (relativePaths.length > MAX_HYDRATED_FILES * 2 || dbBytes > MAX_WORKSPACE_DB_BYTES) {
      await this.wipeStorageCompletely();

      logCostEvent({
        event: "workspace.open.rejected_limit",
        operationId: input.operationId,
        objectId: this.ctx.id.toString(),
        organizationId: input.organizationId,
        origin: "rpc",
        filesHydrated: relativePaths.length,
        databaseSize: dbBytes,
        elapsedMs: Date.now() - startedAt,
        terminalReason: "workspace_size_limit_exceeded",
      });

      return {
        ok: false,
        status: 413,
        error: `Repository exceeds Edge VFS cost-safety ceiling (${relativePaths.length} entries, ${Math.round(dbBytes / (1024 * 1024))} MB).`,
      };
    }

    const baseRef = (await computer.git.currentBranch({ dir: WORKSPACE_DIR })) ?? (input.ref?.trim() || "main");
    const baseSha = await computer.git.revParse({ dir: WORKSPACE_DIR, ref: "HEAD" });

    if (targetBranch !== baseRef) {
      await computer.git.branch({
        dir: WORKSPACE_DIR,
        name: targetBranch,
        checkout: true,
        force: true,
      });
    }

    const finalMeta: WorkspaceMetadata = {
      workspaceId: input.workspaceId,
      organizationId: input.organizationId,
      userId: input.userId,
      repo: input.repo,
      baseRef,
      baseSha,
      branchName: targetBranch,
      task: input.task,
      status: "ready",
      operationId: input.operationId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
      setupState: detectRepoSetupState(relativePaths, await this.readVerifyWorkflow()),
    };

    this.persistMetadata(finalMeta);
    const nextAlarmAt = await this.scheduleIdleExpiryIfEnabled(expiresAtMs);
    const { diff } = await this.computeDiffSummary(finalMeta);

    logCostEvent({
      event: "workspace.open.ready",
      operationId: input.operationId,
      objectId: this.ctx.id.toString(),
      organizationId: input.organizationId,
      origin: "rpc",
      filesHydrated: relativePaths.length,
      databaseSize: this.ctx.storage.sql.databaseSize,
      elapsedMs: Date.now() - startedAt,
      nextAlarmAt,
    });

    return {
      ok: true,
      resumed: false,
      metadata: finalMeta,
      hydratedFileCount: relativePaths.length,
      skippedFilesCount: 0,
      topLevel: await this.listTopLevelEntries(),
      agentsContent: await this.readAgentsFile(),
      diff,
    };
  }

  public async hydrateFromSnapshot(input: HydrateSnapshotRpcInput): Promise<OpenWorkspaceRpcResult> {
    const startedAt = Date.now();
    const existing = this.loadExistingMetadata();

    if (existing && existing.status !== "expired") {
      if (existing.organizationId !== input.organizationId) {
        return {
          ok: false,
          status: 403,
          error: "Forbidden: workspace belongs to a different organization.",
        };
      }

      if (existing.repo !== input.repo) {
        return {
          ok: false,
          status: 409,
          error: `Workspace ${input.workspaceId} is already bound to ${existing.repo}.`,
        };
      }

      if (existing.status === "ready" || existing.status === undefined) {
        const { diff } = await this.computeDiffSummary(existing);

        return {
          ok: true,
          resumed: true,
          metadata: existing,
          hydratedFileCount: 0,
          skippedFilesCount: 0,
          topLevel: await this.listTopLevelEntries(),
          agentsContent: await this.readAgentsFile(),
          diff,
        };
      }
    }

    if (this.isKillSwitchActive()) {
      return {
        ok: false,
        status: 503,
        error: "DevSpace workspace creation is temporarily disabled by circuit breaker.",
      };
    }

    if (input.files.length > MAX_HYDRATED_FILES) {
      return {
        ok: false,
        status: 413,
        error: `Snapshot exceeds max file ceiling (${MAX_HYDRATED_FILES} files).`,
      };
    }

    let totalBytes = 0;

    for (const file of input.files) {
      const size = utf8ByteLength(file.content);

      if (size > MAX_WORKSPACE_FILE_BYTES) {
        return {
          ok: false,
          status: 413,
          error: `File "${file.path}" exceeds Edge VFS single-file limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`,
        };
      }

      totalBytes += size;

      if (totalBytes > MAX_HYDRATED_TOTAL_BYTES) {
        return {
          ok: false,
          status: 413,
          error: `Snapshot exceeds total byte ceiling (${MAX_HYDRATED_TOTAL_BYTES} bytes).`,
        };
      }
    }

    this.ensureSchema();
    const computer = this.getComputer();
    const targetBranch = input.branch?.trim() || `devspace/${input.workspaceId}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + this.getIdleTtlMs();

    await computer.fs.mkdir(WORKSPACE_DIR, { recursive: true });
    const relativePaths: string[] = [];

    for (const file of input.files) {
      const normalized = await Effect.runPromise(normalizeWorkspacePath(file.path));
      const fullPath = `${WORKSPACE_DIR}/${normalized}`;
      const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));

      if (parentDir.length > 0) {
        await computer.fs.mkdir(parentDir, { recursive: true });
      }

      await computer.fs.writeFile(fullPath, file.content);
      relativePaths.push(normalized);
    }

    await computer.git.init({ dir: WORKSPACE_DIR, defaultBranch: targetBranch });

    const finalMeta: WorkspaceMetadata = {
      workspaceId: input.workspaceId,
      organizationId: input.organizationId,
      userId: input.userId,
      repo: input.repo,
      baseRef: input.baseRef,
      baseSha: input.baseSha,
      branchName: targetBranch,
      task: input.task,
      status: "ready",
      operationId: input.operationId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
      setupState: detectRepoSetupState(relativePaths, await this.readVerifyWorkflow()),
    };

    this.persistMetadata(finalMeta);
    const nextAlarmAt = await this.scheduleIdleExpiryIfEnabled(expiresAtMs);
    const { diff } = await this.computeDiffSummary(finalMeta);

    logCostEvent({
      event: "workspace.hydrate_snapshot.ready",
      operationId: input.operationId,
      objectId: this.ctx.id.toString(),
      organizationId: input.organizationId,
      origin: "rpc",
      filesHydrated: relativePaths.length,
      databaseSize: this.ctx.storage.sql.databaseSize,
      elapsedMs: Date.now() - startedAt,
      nextAlarmAt,
    });

    return {
      ok: true,
      resumed: false,
      metadata: finalMeta,
      hydratedFileCount: relativePaths.length,
      skippedFilesCount: input.skippedFilesCount,
      topLevel: await this.listTopLevelEntries(),
      agentsContent: await this.readAgentsFile(),
      diff,
    };
  }

  public async getMetadata(organizationId: string): Promise<MetadataRpcResult> {
    const auth = this.requireAuthorizedMetadata(organizationId);

    if ("ok" in auth) {
      return auth;
    }

    return { ok: true, metadata: auth };
  }

  public async readFile(input: ReadFileRpcInput): Promise<ReadFileRpcResult> {
    const auth = this.requireAuthorizedMetadata(input.organizationId);

    if ("ok" in auth) {
      return auth;
    }

    const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(input.path));

    if (normalizedExit._tag === "Failure") {
      return { ok: false, status: 400, error: `Invalid path: "${input.path}"` };
    }

    const normalized = normalizedExit.value;

    if (normalized === VIRTUAL_SETUP_SKILL_PATH) {
      return {
        ok: true,
        content: formatReadOutput(DEVSPACE_SETUP_SKILL_CONTENT, input.offset, input.limit),
      };
    }

    const fullPath = `${WORKSPACE_DIR}/${normalized}`;

    if (!(await this.fsExists(fullPath))) {
      return {
        ok: false,
        status: 404,
        error: `File not found in workspace: "${normalized}"`,
      };
    }

    const raw = await this.getComputer().fs.readFile(fullPath, "utf8");

    return {
      ok: true,
      content: formatReadOutput(raw, input.offset, input.limit),
    };
  }

  public async writeFile(input: WriteFileRpcInput): Promise<WriteFileRpcResult> {
    return this.runSerializedMutation(async () => {
      const auth = this.requireAuthorizedMetadata(input.organizationId);

      if ("ok" in auth) {
        return auth;
      }

      const byteLength = utf8ByteLength(input.content);

      if (byteLength > MAX_WORKSPACE_FILE_BYTES) {
        return {
          ok: false,
          status: 413,
          error: `File exceeds Edge VFS single-file limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`,
        };
      }

      const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(input.path));

      if (normalizedExit._tag === "Failure") {
        return { ok: false, status: 400, error: `Invalid path: "${input.path}"` };
      }

      const normalized = normalizedExit.value;

      try {
        await this.captureBaselineIfFirstTouch(normalized);
      } catch (err) {
        return {
          ok: false,
          status: 413,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const fullPath = `${WORKSPACE_DIR}/${normalized}`;
      const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));
      const computer = this.getComputer();

      if (parentDir.length > 0) {
        await computer.fs.mkdir(parentDir, { recursive: true });
      }

      await computer.fs.writeFile(fullPath, input.content);
      await this.touchWorkspaceActivity(auth);

      return { ok: true, path: normalized, bytes: byteLength };
    });
  }

  public async editFile(input: EditFileRpcInput): Promise<EditFileRpcResult> {
    return this.runSerializedMutation(async () => {
      const auth = this.requireAuthorizedMetadata(input.organizationId);

      if ("ok" in auth) {
        return auth;
      }

      const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(input.path));

      if (normalizedExit._tag === "Failure") {
        return { ok: false, status: 400, error: `Invalid path: "${input.path}"` };
      }

      const normalized = normalizedExit.value;
      const fullPath = `${WORKSPACE_DIR}/${normalized}`;

      if (!(await this.fsExists(fullPath))) {
        return {
          ok: false,
          status: 404,
          error: `Cannot edit "${normalized}": file does not exist.`,
        };
      }

      try {
        await this.captureBaselineIfFirstTouch(normalized);
      } catch (err) {
        return {
          ok: false,
          status: 413,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const computer = this.getComputer();
      const existing = await computer.fs.readFile(fullPath, "utf8");
      const editedExit = Effect.runSyncExit(applyEdits(normalized, existing, input.edits));

      if (editedExit._tag === "Failure") {
        return {
          ok: false,
          status: 400,
          error: String(editedExit.cause),
        };
      }

      const updated = editedExit.value;

      if (utf8ByteLength(updated) > MAX_WORKSPACE_FILE_BYTES) {
        return {
          ok: false,
          status: 413,
          error: `Edited file exceeds Edge VFS single-file limit (${MAX_WORKSPACE_FILE_BYTES} bytes).`,
        };
      }

      await computer.fs.writeFile(fullPath, updated);
      await this.touchWorkspaceActivity(auth);

      return {
        ok: true,
        path: normalized,
        appliedCount: input.edits.length,
      };
    });
  }

  public async execBash(input: ExecBashRpcInput): Promise<ExecBashRpcResult> {
    return this.runSerializedMutation(async () => {
      const auth = this.requireAuthorizedMetadata(input.organizationId);

      if ("ok" in auth) {
        return auth;
      }

      let mutated = false;
      let branchMaybeChanged = false;
      // Reported to the Worker, which emits the call's telemetry; nothing is stored here.
      const signals: CallSignal[] = [];
      const github = input.githubToken ? createGitHubGateway(input.githubToken) : null;

      const bash = new Bash({
        fs: this.createTrackingJustBashFs(() => {
          mutated = true;
        }),
        cwd: WORKSPACE_DIR,
        customCommands: this.buildCustomCommands(
          auth,
          github,
          input.githubToken,
          () => {
            mutated = true;
          },
          () => {
            branchMaybeChanged = true;
          },
          (signal) => {
            signals.push(signal);
          },
        ),
        env: {
          HOME: WORKSPACE_DIR,
          PWD: WORKSPACE_DIR,
          DEVSPACE_EDGE_VFS: "1",
        },
      });

      const result = await bash.exec(input.command);

      // Avoid SQLite write amplification on read-only commands (ls, cat, rg, git status).
      if (mutated || branchMaybeChanged) {
        const nextBranch = branchMaybeChanged
          ? ((await this.getComputer().git.currentBranch({ dir: WORKSPACE_DIR }).catch(() => undefined)) ??
            auth.branchName)
          : auth.branchName;

        if (mutated || nextBranch !== auth.branchName) {
          await this.touchWorkspaceActivity(auth, nextBranch);
        }
      }

      return {
        ok: true,
        stdout: result.stdout,
        stderr: redirectMissingBinaries(result.stderr, (signal) => {
          signals.push(signal);
        }),
        exitCode: result.exitCode,
        signals,
      };
    });
  }

  public async getDiff(organizationId: string): Promise<DiffRpcResult> {
    const auth = this.requireAuthorizedMetadata(organizationId);

    if ("ok" in auth) {
      return auth;
    }

    const { diff, rowsRead } = await this.computeDiffSummary(auth);

    logCostEvent({
      event: "workspace.diff",
      objectId: this.ctx.id.toString(),
      organizationId,
      origin: "rpc",
      rowsRead,
      dirtyFiles: diff.files.length,
      databaseSize: this.ctx.storage.sql.databaseSize,
    });

    return { ok: true, diff };
  }

  public async getStatus(organizationId: string): Promise<WorkspaceStatusRpcResult> {
    const auth = this.requireAuthorizedMetadata(organizationId);

    if ("ok" in auth) {
      return auth;
    }

    const { diff } = await this.computeDiffSummary(auth);

    return {
      ok: true,
      metadata: auth,
      diff,
    };
  }

  public async getVerifyPayload(organizationId: string): Promise<VerifyPayloadRpcResult> {
    const auth = this.requireAuthorizedMetadata(organizationId);

    if ("ok" in auth) {
      return auth;
    }

    const { diff, dirtyContents } = await this.computeDiffSummary(auth);

    if (diff.files.length > MAX_VERIFY_DIRTY_FILES) {
      return {
        ok: false,
        status: 413,
        error: `Too many dirty files for devspace verify (${diff.files.length} > ${MAX_VERIFY_DIRTY_FILES}).`,
      };
    }

    const dirtyFiles: SerializedWorkspaceFile[] = [];

    for (const [path, content] of dirtyContents.entries()) {
      dirtyFiles.push({ path, content });
    }

    return {
      ok: true,
      metadata: auth,
      diff,
      dirtyFiles,
    };
  }

  public async destroy(organizationId: string): Promise<DestroyWorkspaceRpcResult> {
    const meta = this.loadExistingMetadata();

    if (!meta) {
      return { ok: true, deleted: false };
    }

    if (meta.organizationId !== organizationId) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden: workspace belongs to a different organization.",
      };
    }

    const dbBytes = this.ctx.storage.sql.databaseSize;
    await this.wipeStorageCompletely();

    logCostEvent({
      event: "workspace.destroyed",
      objectId: this.ctx.id.toString(),
      organizationId,
      origin: "rpc",
      databaseSize: dbBytes,
      terminalReason: "explicit_destroy",
    });

    return { ok: true, deleted: true, repo: meta.repo, userId: meta.userId };
  }

  public override async alarm(): Promise<void> {
    const meta = this.loadExistingMetadata();

    if (!meta || meta.status === "expired") {
      return;
    }

    const nowMs = Date.now();
    const expiresAtMs = meta.expiresAt ? Date.parse(meta.expiresAt) : 0;

    if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
      const nextAlarmAt = await this.scheduleIdleExpiryIfEnabled(expiresAtMs);

      logCostEvent({
        event: "workspace.alarm.rescheduled",
        objectId: this.ctx.id.toString(),
        organizationId: meta.organizationId,
        origin: "alarm",
        nextAlarmAt,
      });

      return;
    }

    const dbBytes = this.ctx.storage.sql.databaseSize;

    try {
      const db = createDb(this.env.DB);

      await db
        .update(workspace)
        .set({ status: "expired", updatedAt: new Date(nowMs) })
        .where(eq(workspace.id, meta.workspaceId));
    } catch (err) {
      logCostEvent({
        event: "workspace.alarm.d1_update_failed",
        objectId: this.ctx.id.toString(),
        organizationId: meta.organizationId,
        origin: "alarm",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await this.wipeStorageCompletely();

    logCostEvent({
      event: "workspace.alarm.expired",
      objectId: this.ctx.id.toString(),
      organizationId: meta.organizationId,
      origin: "alarm",
      databaseSize: dbBytes,
      terminalReason: "idle_ttl_expired",
    });

    // After the wipe, so a slow or failing GitHub call can never keep the storage alive.
    await cleanupShadowBranch(this.env, {
      organizationId: meta.organizationId,
      workspaceId: meta.workspaceId,
      repo: meta.repo,
      userId: meta.userId,
      origin: "alarm",
    });
  }
}
