import { createTwoFilesPatch } from "diff";
import { Effect } from "effect";
import { EditConflictError, PathTraversalError } from "./errors.ts";
import type { EditBlock, FileChange, FileChangeKind, WorkspaceDiffSummary } from "./types.ts";

export function normalizeWorkspacePath(rawPath: string): Effect.Effect<string, PathTraversalError> {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = cleaned.split("/");
  const resolved: string[] = [];

  for (const segment of segments) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      return Effect.fail(
        new PathTraversalError({
          path: rawPath,
          message: `Path traversal is not allowed: "${rawPath}"`,
        }),
      );
    }

    resolved.push(segment);
  }

  if (resolved.length === 0) {
    return Effect.fail(
      new PathTraversalError({
        path: rawPath,
        message: `Path must reference a file inside the workspace: "${rawPath}"`,
      }),
    );
  }

  return Effect.succeed(resolved.join("/"));
}

interface MatchedEditRegion {
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

export function applyEdits(
  path: string,
  originalContent: string,
  edits: ReadonlyArray<EditBlock>,
): Effect.Effect<string, EditConflictError> {
  if (edits.length === 0) {
    return Effect.fail(
      new EditConflictError({
        path,
        message: "At least one edit block is required.",
      }),
    );
  }

  const regions: MatchedEditRegion[] = [];

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];

    if (!edit || edit.oldText.length === 0) {
      return Effect.fail(
        new EditConflictError({
          path,
          message: `Edit #${index + 1} has empty old_text.`,
        }),
      );
    }

    const firstIndex = originalContent.indexOf(edit.oldText);

    if (firstIndex === -1) {
      return Effect.fail(
        new EditConflictError({
          path,
          message: `Edit #${index + 1} failed: exact old_text was not found in "${path}".`,
        }),
      );
    }

    const secondIndex = originalContent.indexOf(edit.oldText, firstIndex + 1);

    if (secondIndex !== -1) {
      return Effect.fail(
        new EditConflictError({
          path,
          message: `Edit #${index + 1} failed: old_text matched multiple locations in "${path}". Include more surrounding context.`,
        }),
      );
    }

    regions.push({
      start: firstIndex,
      end: firstIndex + edit.oldText.length,
      newText: edit.newText,
    });
  }

  regions.sort((left, right) => left.start - right.start);

  for (let index = 1; index < regions.length; index += 1) {
    const previous = regions[index - 1];
    const current = regions[index];

    if (previous && current && current.start < previous.end) {
      return Effect.fail(
        new EditConflictError({
          path,
          message: `Edits overlap in "${path}". Provide non-overlapping edit blocks.`,
        }),
      );
    }
  }

  let output = "";
  let cursor = 0;

  for (const region of regions) {
    output += originalContent.slice(cursor, region.start);
    output += region.newText;
    cursor = region.end;
  }

  output += originalContent.slice(cursor);

  return Effect.succeed(output);
}

export function formatReadOutput(content: string, offset?: number, limit?: number): string {
  const lines = content.split("\n");
  const startLine = Math.max(1, offset ?? 1);
  const maxLines = Math.max(1, limit ?? 500);
  const startIndex = startLine - 1;
  const endIndex = Math.min(lines.length, startIndex + maxLines);
  const formatted: string[] = [];

  for (let index = startIndex; index < endIndex; index += 1) {
    const lineNum = index + 1;
    const text = lines[index] ?? "";
    formatted.push(`${String(lineNum).padStart(4, " ")} | ${text}`);
  }

  if (endIndex < lines.length) {
    formatted.push(`... (${lines.length - endIndex} more lines; pass offset=${endIndex + 1} to continue)`);
  }

  return formatted.join("\n");
}

function countPatchLines(patch: string) {
  let additions = 0;
  let deletions = 0;
  const lines = patch.split("\n");

  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

export interface DirtyFileSnapshot {
  readonly path: string;
  readonly existed: boolean;
  readonly baseContent: string | null;
  readonly currentContent: string | null;
}

export function computeDirtyWorkspaceDiff(params: {
  readonly workspaceId: string;
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly entries: ReadonlyArray<DirtyFileSnapshot>;
}): WorkspaceDiffSummary {
  const sorted = [...params.entries].sort((left, right) => left.path.localeCompare(right.path));
  const changes: FileChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const entry of sorted) {
    const before = entry.existed ? (entry.baseContent ?? "") : undefined;
    const after = entry.currentContent ?? undefined;

    if (before === after) {
      continue;
    }

    let kind: FileChangeKind = "modified";

    if (before === undefined) {
      kind = "added";
    } else if (after === undefined) {
      kind = "deleted";
    }

    const oldHeader = before === undefined ? "/dev/null" : `a/${entry.path}`;
    const newHeader = after === undefined ? "/dev/null" : `b/${entry.path}`;

    const patch = createTwoFilesPatch(oldHeader, newHeader, before ?? "", after ?? "", "", "", {
      context: 3,
    });

    const counts = countPatchLines(patch);
    totalAdditions += counts.additions;
    totalDeletions += counts.deletions;

    changes.push({
      path: entry.path,
      kind,
      additions: counts.additions,
      deletions: counts.deletions,
      patch,
    });
  }

  const patchBlocks: string[] = [];

  for (const change of changes) {
    patchBlocks.push(change.patch);
  }

  return {
    workspaceId: params.workspaceId,
    repo: params.repo,
    baseRef: params.baseRef,
    baseSha: params.baseSha,
    totalAdditions,
    totalDeletions,
    files: changes,
    unifiedDiff: patchBlocks.join("\n"),
  };
}

export function computeWorkspaceDiff(params: {
  readonly workspaceId: string;
  readonly repo: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly baseFiles: ReadonlyMap<string, string>;
  readonly currentFiles: ReadonlyMap<string, string>;
}): WorkspaceDiffSummary {
  const allPaths = new Set<string>();

  for (const key of params.baseFiles.keys()) {
    allPaths.add(key);
  }

  for (const key of params.currentFiles.keys()) {
    allPaths.add(key);
  }

  const sortedPaths = Array.from(allPaths).sort();
  const changes: FileChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const filePath of sortedPaths) {
    const before = params.baseFiles.get(filePath);
    const after = params.currentFiles.get(filePath);

    if (before === after) {
      continue;
    }

    let kind: FileChangeKind = "modified";

    if (before === undefined) {
      kind = "added";
    } else if (after === undefined) {
      kind = "deleted";
    }

    const oldHeader = before === undefined ? "/dev/null" : `a/${filePath}`;
    const newHeader = after === undefined ? "/dev/null" : `b/${filePath}`;

    const patch = createTwoFilesPatch(oldHeader, newHeader, before ?? "", after ?? "", "", "", {
      context: 3,
    });

    const counts = countPatchLines(patch);
    totalAdditions += counts.additions;
    totalDeletions += counts.deletions;

    changes.push({
      path: filePath,
      kind,
      additions: counts.additions,
      deletions: counts.deletions,
      patch,
    });
  }

  const patchBlocks: string[] = [];

  for (const change of changes) {
    patchBlocks.push(change.patch);
  }

  return {
    workspaceId: params.workspaceId,
    repo: params.repo,
    baseRef: params.baseRef,
    baseSha: params.baseSha,
    totalAdditions,
    totalDeletions,
    files: changes,
    unifiedDiff: patchBlocks.join("\n"),
  };
}
