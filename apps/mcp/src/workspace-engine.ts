import {
  DEVSPACE_SETUP_SKILL_CONTENT,
  FileNotFoundError,
  applyEdits,
  computeWorkspaceDiff,
  formatReadOutput,
  normalizeWorkspacePath,
  type BashExecutionOutput,
  type EditBlock,
  type WorkspaceDiffSummary,
  type WorkspaceMetadata,
} from "@devspace/core";
import type { GitHubGateway } from "@devspace/github";
import { Effect } from "effect";
import { Bash, InMemoryFs } from "just-bash";
import { buildVfsCommands } from "./vfs-commands.ts";

export const VIRTUAL_SETUP_SKILL_PATH = ".devspace/skills/devspace-setup.md";

export interface WorkspacePersistence {
  readonly saveMetadata: (meta: WorkspaceMetadata) => void;
  readonly replaceBaseFiles: (files: ReadonlyMap<string, string>) => void;
  readonly upsertCurrentFile: (path: string, content: string) => void;
  readonly deleteCurrentFile: (path: string) => void;
}

export class WorkspaceEngine {
  private metadata: WorkspaceMetadata | null = null;
  private readonly baseFiles = new Map<string, string>();
  private readonly currentFiles = new Map<string, string>();
  private readonly persistence: WorkspacePersistence | null;

  constructor(persistence?: WorkspacePersistence) {
    this.persistence = persistence ?? null;
  }

  public isHydrated(): boolean {
    return this.metadata !== null;
  }

  public getMetadata(): WorkspaceMetadata {
    if (!this.metadata) {
      throw new Error("Workspace is not hydrated.");
    }

    return this.metadata;
  }

  public loadFromSnapshot(
    metadata: WorkspaceMetadata,
    baseFiles: ReadonlyMap<string, string>,
    currentFiles?: ReadonlyMap<string, string>,
    persist = true,
  ): void {
    this.metadata = metadata;
    this.baseFiles.clear();
    this.currentFiles.clear();

    for (const [path, content] of baseFiles.entries()) {
      this.baseFiles.set(path, content);
      this.currentFiles.set(path, content);
    }

    if (currentFiles) {
      this.currentFiles.clear();

      for (const [path, content] of currentFiles.entries()) {
        this.currentFiles.set(path, content);
      }
    }

    if (persist && this.persistence) {
      this.persistence.saveMetadata(metadata);
      this.persistence.replaceBaseFiles(this.baseFiles);

      for (const [path, content] of this.currentFiles.entries()) {
        this.persistence.upsertCurrentFile(path, content);
      }
    }
  }

  public readFile(rawPath: string, offset?: number, limit?: number): Effect.Effect<string, FileNotFoundError> {
    const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(rawPath));

    if (normalizedExit._tag === "Failure") {
      return Effect.fail(new FileNotFoundError({ path: rawPath, message: `Invalid path "${rawPath}"` }));
    }

    const path = normalizedExit.value;

    if (path === VIRTUAL_SETUP_SKILL_PATH) {
      return Effect.succeed(formatReadOutput(DEVSPACE_SETUP_SKILL_CONTENT, offset, limit));
    }

    const content = this.currentFiles.get(path);

    if (content === undefined) {
      return Effect.fail(
        new FileNotFoundError({
          path,
          message: `File not found in workspace: "${path}"`,
        }),
      );
    }

    return Effect.succeed(formatReadOutput(content, offset, limit));
  }

  public writeFile(rawPath: string, content: string): Effect.Effect<{ readonly path: string; readonly bytes: number }, FileNotFoundError> {
    const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(rawPath));

    if (normalizedExit._tag === "Failure") {
      return Effect.fail(new FileNotFoundError({ path: rawPath, message: `Invalid path "${rawPath}"` }));
    }

    const path = normalizedExit.value;
    this.currentFiles.set(path, content);
    this.touchUpdatedAt();
    this.persistence?.upsertCurrentFile(path, content);

    return Effect.succeed({ path, bytes: content.length });
  }

  public editFile(
    rawPath: string,
    edits: ReadonlyArray<EditBlock>,
  ): Effect.Effect<{ readonly path: string; readonly appliedCount: number }, FileNotFoundError> {
    const normalizedExit = Effect.runSyncExit(normalizeWorkspacePath(rawPath));

    if (normalizedExit._tag === "Failure") {
      return Effect.fail(new FileNotFoundError({ path: rawPath, message: `Invalid path "${rawPath}"` }));
    }

    const path = normalizedExit.value;
    const existing = this.currentFiles.get(path);

    if (existing === undefined) {
      return Effect.fail(
        new FileNotFoundError({
          path,
          message: `Cannot edit "${path}": file does not exist in workspace.`,
        }),
      );
    }

    const editedExit = Effect.runSyncExit(applyEdits(path, existing, edits));

    if (editedExit._tag === "Failure") {
      return Effect.fail(
        new FileNotFoundError({
          path,
          message: String(editedExit.cause),
        }),
      );
    }

    this.currentFiles.set(path, editedExit.value);
    this.touchUpdatedAt();
    this.persistence?.upsertCurrentFile(path, editedExit.value);

    return Effect.succeed({ path, appliedCount: edits.length });
  }

  public getDiff(): WorkspaceDiffSummary {
    const meta = this.getMetadata();

    return computeWorkspaceDiff({
      workspaceId: meta.workspaceId,
      repo: meta.repo,
      baseRef: meta.baseRef,
      baseSha: meta.baseSha,
      baseFiles: this.baseFiles,
      currentFiles: this.currentFiles,
    });
  }

  public listTopLevelEntries(): ReadonlyArray<string> {
    const topLevel = new Set<string>();

    for (const filePath of this.currentFiles.keys()) {
      const firstSegment = filePath.split("/")[0] ?? filePath;
      topLevel.add(filePath.includes("/") ? `${firstSegment}/` : firstSegment);
    }

    return Array.from(topLevel).sort();
  }

  public getAgentsFileContent(): string | null {
    return this.currentFiles.get("AGENTS.md") ?? this.currentFiles.get("CLAUDE.md") ?? null;
  }

  public async execBash(command: string, github: GitHubGateway | null): Promise<BashExecutionOutput> {
    const initialFiles: Record<string, string> = {};

    for (const [path, content] of this.currentFiles.entries()) {
      initialFiles[`/workspace/${path}`] = content;
    }

    const fs = new InMemoryFs(initialFiles);

    const customCommands = buildVfsCommands({
      getMetadata: () => this.getMetadata(),
      getCurrentFiles: () => this.currentFiles,
      getDiff: () => this.getDiff(),
      setBranchName: (branchName) => {
        if (this.metadata) {
          this.metadata = {
            ...this.metadata,
            branchName,
            updatedAt: new Date().toISOString(),
          };
          this.persistence?.saveMetadata(this.metadata);
        }
      },
      restoreFile: (filePath) => {
        const base = this.baseFiles.get(filePath);

        if (base === undefined) {
          return false;
        }

        this.currentFiles.set(filePath, base);
        this.persistence?.upsertCurrentFile(filePath, base);

        return true;
      },
      github,
    });

    const bash = new Bash({
      fs,
      cwd: "/workspace",
      customCommands,
      env: {
        HOME: "/workspace",
        PWD: "/workspace",
        DEVSPACE_EDGE_VFS: "1",
      },
    });

    const result = await bash.exec(command);

    const allFsPaths = fs.getAllPaths();
    const nextFilePaths = new Set<string>();

    for (const fullPath of allFsPaths) {
      if (!fullPath.startsWith("/workspace/")) {
        continue;
      }

      const relPath = fullPath.slice("/workspace/".length);

      if (relPath.length === 0) {
        continue;
      }

      const stat = await fs.stat(fullPath);

      if (!stat.isFile) {
        continue;
      }

      nextFilePaths.add(relPath);
      const nextContent = await fs.readFile(fullPath);

      if (this.currentFiles.get(relPath) !== nextContent) {
        this.currentFiles.set(relPath, nextContent);
        this.persistence?.upsertCurrentFile(relPath, nextContent);
      }
    }

    for (const existingPath of Array.from(this.currentFiles.keys())) {
      if (!nextFilePaths.has(existingPath)) {
        this.currentFiles.delete(existingPath);
        this.persistence?.deleteCurrentFile(existingPath);
      }
    }

    this.touchUpdatedAt();

    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    };
  }

  private touchUpdatedAt(): void {
    if (!this.metadata) {
      return;
    }

    this.metadata = {
      ...this.metadata,
      updatedAt: new Date().toISOString(),
    };
    this.persistence?.saveMetadata(this.metadata);
  }
}
