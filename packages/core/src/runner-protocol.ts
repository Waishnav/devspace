// Wire protocol between `devspace-runner` (inside a Codespace) and DevSpace
// (`RepoRunnerDO`). One JSON object per WebSocket text message. Both sides
// parse every inbound frame with `parseRunnerFrame` and only ever send frames
// built through `encodeRunnerFrame`, so the schemas below are the contract.
//
// Authentication happens on the WebSocket upgrade (`Authorization: Bearer
// <DEVSPACE_RUNNER_TOKEN>` plus `X-Codespace-Name`), never inside a frame, so
// the token cannot leak into frame logs.
import { z } from "zod";
import { MAX_DIRTY_FILES, MAX_RG_MATCHES, MAX_WORKSPACE_FILE_BYTES } from "./limits.ts";

export const RUNNER_PROTOCOL_VERSION = 1;

/** Ceiling on the file content carried by one handoff, in either direction. */
export const MAX_HANDOFF_BYTES = 20 * 1024 * 1024;

/** Ceiling on files reported by one `handoff_out`, mirroring the edge's dirty-file ceiling. */
export const MAX_HANDOFF_FILES = MAX_DIRTY_FILES;

/** Hard limit on one command, whatever timeout the caller asks for. */
export const MAX_EXEC_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_EXEC_TIMEOUT_MS = MAX_EXEC_TIMEOUT_MS;

/** Output kept per exec for resumption; older output is dropped and reported as truncated. */
export const MAX_EXEC_BUFFERED_BYTES = 2 * 1024 * 1024;
export const MAX_GREP_MATCHES = MAX_RG_MATCHES;
export const MAX_LIST_ENTRIES = 5000;

// Every string and array a frame carries is bounded here, so a parser never accepts
// unbounded input before any application check runs.

/** Largest `exec_output` chunk; the runner splits output to fit. */
export const MAX_EXEC_OUTPUT_CHUNK_BYTES = 64 * 1024;

/** Skipped entries one `handoff_out` lists; any entry at all makes the handoff partial. */
export const MAX_SKIPPED_REPORTED = 1000;
export const MAX_REPORTED_WORKTREES = 100;
export const MAX_REPORTED_EXECS = 1000;
export const MAX_ERROR_MESSAGE_CHARS = 4096;
export const MAX_GREP_TEXT_CHARS = 2048;

/** No frame is read past this many characters; it is the platform's WebSocket message ceiling. */
export const MAX_RUNNER_FRAME_CHARS = 32 * 1024 * 1024;

export function utf8ByteLength(value: string): number {
  let bytes = 0;

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);

      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }

  return bytes;
}

// Workspace ids name a directory under `.devspace/worktrees/`, so they are a
// strict token rather than a free string.
/** A workspace id: valid in a worktree path, a branch name and every runner frame. */
export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const WorkspaceId = z.string().regex(WORKSPACE_ID_PATTERN, "invalid workspace id");
const ExecId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "invalid exec id");
const RequestId = z.string().min(1).max(128);
const RelativePath = z.string().min(1).max(4096);

/** A path as the runner reports it back. */
const ReportedPath = z.string().max(4096);
const ErrorMessage = z.string().max(MAX_ERROR_MESSAGE_CHARS);
const Sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "expected a full commit sha");
const Repository = z.string().regex(/^[^/\s]+\/[^/\s]+$/, "expected owner/name");

const FileContent = z
  .string()
  .refine((value) => utf8ByteLength(value) <= MAX_WORKSPACE_FILE_BYTES, "file exceeds MAX_WORKSPACE_FILE_BYTES");

// ---------------------------------------------------------------------------
// Server -> runner
// ---------------------------------------------------------------------------

/** A dirty file from the edge: `content: null` means the file is deleted. */
export const HandoffFile = z.object({
  path: RelativePath,
  content: FileContent.nullable(),
});

export type HandoffFile = z.infer<typeof HandoffFile>;

/** A conservative subset of `git check-ref-format --branch`: no option-like or relative names. */
const BranchName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "invalid branch name")
  .refine((value) => !value.includes("..") && !value.endsWith("/") && !value.endsWith(".lock") && !value.includes("//"), "invalid branch name");

export const HandoffInFrame = z.object({
  type: z.literal("handoff_in"),
  id: RequestId,
  workspaceId: WorkspaceId,
  repository: Repository,
  baseSha: Sha,
  /**
   * The workspace's working branch (`devspace/<workspace_id>` by default). The worktree is put
   * on it, tracking `origin/<branch>`, so a `git push` run in the Codespace lands there.
   */
  branch: BranchName.optional(),
  files: z
    .array(HandoffFile)
    .max(MAX_HANDOFF_FILES)
    .refine(
      (files) => files.reduce((sum, file) => sum + (file.content === null ? 0 : utf8ByteLength(file.content)), 0) <= MAX_HANDOFF_BYTES,
      "handoff exceeds MAX_HANDOFF_BYTES",
    ),
});

export const EditBlockSchema = z.object({
  oldText: z.string(),
  newText: z.string(),
});

export const FileOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("read"), path: RelativePath }),
  z.object({ op: z.literal("write"), path: RelativePath, content: FileContent }),
  z.object({ op: z.literal("edit"), path: RelativePath, edits: z.array(EditBlockSchema).min(1).max(100) }),
  z.object({
    op: z.literal("list"),
    path: RelativePath.optional(),
    recursive: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("grep"),
    pattern: z.string().min(1).max(1000),
    path: RelativePath.optional(),
    fixedStrings: z.boolean().optional(),
    ignoreCase: z.boolean().optional(),
    maxMatches: z.number().int().min(1).max(MAX_GREP_MATCHES).optional(),
  }),
]);

export type FileOperation = z.infer<typeof FileOperation>;

export const FileOpFrame = z.object({
  type: z.literal("file_op"),
  id: RequestId,
  workspaceId: WorkspaceId,
  operation: FileOperation,
});

/**
 * Starts a command, or resumes one: an `execId` the runner already knows is
 * never run twice. The runner replays buffered output from `fromOffset` and,
 * if the command has finished, its `exec_result`.
 */
export const ExecRequestFrame = z.object({
  type: z.literal("exec_request"),
  id: RequestId,
  execId: ExecId,
  workspaceId: WorkspaceId,
  command: z.string().min(1).max(64 * 1024),
  timeoutMs: z.number().int().min(1).max(MAX_EXEC_TIMEOUT_MS).optional(),
  fromOffset: z.number().int().min(0).optional(),
  /**
   * Only resume: an `execId` the runner does not know fails with `not_found`
   * instead of starting. The server sets it when it lost track of a command
   * (hibernation, a runner restart), so a resume can never run it a second time.
   */
  resumeOnly: z.boolean().optional(),
});

export const CancelFrame = z.object({
  type: z.literal("cancel"),
  execId: ExecId,
});

export const HandoffOutFrame = z.object({
  type: z.literal("handoff_out"),
  id: RequestId,
  workspaceId: WorkspaceId,
});

/**
 * The edge took back everything a complete `handoff_out` reported. `tree` echoes that
 * report's tree, so a change made after the report is never counted as synced. Until
 * a matching acknowledgement arrives the worktree stays unsynced: never pruned, and a
 * later `handoff_in` over changed content is refused with `unsynced_changes`.
 */
export const HandoffAckFrame = z.object({
  type: z.literal("handoff_ack"),
  id: RequestId,
  workspaceId: WorkspaceId,
  tree: z.string().min(1).max(128),
});

/**
 * The workspace was deleted: remove its worktree whether or not it is synced, after
 * stopping its commands. The only way an unsynced worktree is ever removed.
 */
export const DiscardWorktreeFrame = z.object({
  type: z.literal("discard_worktree"),
  id: RequestId,
  workspaceId: WorkspaceId,
});

export const ShutdownFrame = z.object({
  type: z.literal("shutdown"),
  reason: z.string().max(500).optional(),
});

// Heartbeats carry no fields so they serialize to one exact string, which is
// what Cloudflare's `setWebSocketAutoResponse` matches without waking the DO.
export const PingFrame = z.object({ type: z.literal("ping") });
export const PongFrame = z.object({ type: z.literal("pong") });
export const PING_MESSAGE = '{"type":"ping"}';
export const PONG_MESSAGE = '{"type":"pong"}';

// ---------------------------------------------------------------------------
// Runner -> server
// ---------------------------------------------------------------------------

export const WorktreeSummary = z.object({
  workspaceId: WorkspaceId,
  baseSha: Sha,
  /** False while the worktree holds changes no `handoff_out` has carried yet. */
  handedOut: z.boolean(),
  lastUsedAt: z.number().int(),
});

export type WorktreeSummary = z.infer<typeof WorktreeSummary>;

export const HelloFrame = z.object({
  type: z.literal("hello"),
  protocolVersion: z.literal(RUNNER_PROTOCOL_VERSION),
  runnerVersion: z.string().max(64),
  codespaceName: z.string().min(1).max(256),
  repository: Repository,
  worktrees: z.array(WorktreeSummary).max(MAX_REPORTED_WORKTREES),
  runningExecIds: z.array(ExecId).max(MAX_REPORTED_EXECS),
});

export const ExecOutputFrame = z.object({
  type: z.literal("exec_output"),
  execId: ExecId,
  stream: z.enum(["stdout", "stderr"]),
  /** Byte offset of `data` in the exec's combined output, for resuming. */
  offset: z.number().int().min(0),
  data: z
    .string()
    .max(MAX_EXEC_OUTPUT_CHUNK_BYTES)
    .refine((value) => utf8ByteLength(value) <= MAX_EXEC_OUTPUT_CHUNK_BYTES, "chunk exceeds MAX_EXEC_OUTPUT_CHUNK_BYTES"),
});

export const ExecEndReason = z.enum(["exited", "timeout", "cancelled", "spawn_failed"]);

export type ExecEndReason = z.infer<typeof ExecEndReason>;

export const ExecResultFrame = z.object({
  type: z.literal("exec_result"),
  execId: ExecId,
  reason: ExecEndReason,
  exitCode: z.number().int().nullable(),
  signal: z.string().max(64).nullable(),
  durationMs: z.number().int().min(0),
  /** Total bytes of combined output the command produced. */
  outputBytes: z.number().int().min(0),
  /** Bytes dropped from the front of the buffer and no longer resumable. */
  droppedBytes: z.number().int().min(0),
  error: ErrorMessage.optional(),
});

export const ListEntry = z.object({
  path: ReportedPath,
  type: z.enum(["file", "dir", "symlink"]),
  size: z.number().int().min(0),
});

export const GrepMatch = z.object({
  path: ReportedPath,
  line: z.number().int().min(1),
  text: z.string().max(MAX_GREP_TEXT_CHARS),
});

export const HandoffOutFile = z.object({
  path: ReportedPath,
  change: z.enum(["added", "modified", "deleted"]),
  /** Null for deletions. */
  content: FileContent.nullable(),
});

export type HandoffOutFile = z.infer<typeof HandoffOutFile>;

export const SkipReason = z.enum(["file_too_large", "handoff_too_large", "too_many_files", "binary", "unsupported_type"]);

export type SkipReason = z.infer<typeof SkipReason>;

export const SkippedFile = z.object({
  path: ReportedPath,
  change: z.enum(["added", "modified", "deleted"]),
  reason: SkipReason,
  bytes: z.number().int().min(0).optional(),
});

export type SkippedFile = z.infer<typeof SkippedFile>;

export const RunnerResultBody = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("handoff_in"),
    workspaceId: WorkspaceId,
    created: z.boolean(),
    applied: z.number().int().min(0),
  }),
  z.object({ kind: z.literal("read"), path: ReportedPath, content: FileContent, bytes: z.number().int() }),
  z.object({ kind: z.literal("write"), path: ReportedPath, bytes: z.number().int() }),
  z.object({ kind: z.literal("edit"), path: ReportedPath, appliedCount: z.number().int() }),
  z.object({ kind: z.literal("list"), entries: z.array(ListEntry).max(MAX_LIST_ENTRIES), truncated: z.boolean() }),
  z.object({ kind: z.literal("grep"), matches: z.array(GrepMatch).max(MAX_GREP_MATCHES), truncated: z.boolean() }),
  z.object({ kind: z.literal("exec_started"), execId: ExecId, resumed: z.boolean() }),
  z.object({
    kind: z.literal("handoff_out"),
    workspaceId: WorkspaceId,
    baseSha: Sha,
    files: z
      .array(HandoffOutFile)
      .max(MAX_HANDOFF_FILES)
      .refine(
        (files) => files.reduce((sum, file) => sum + (file.content === null ? 0 : utf8ByteLength(file.content)), 0) <= MAX_HANDOFF_BYTES,
        "handoff exceeds MAX_HANDOFF_BYTES",
      ),
    /** Changes that exist but were not carried; the edge must treat the workspace as not synced. Capped at MAX_SKIPPED_REPORTED. */
    skipped: z.array(SkippedFile).max(MAX_SKIPPED_REPORTED),
    totalBytes: z.number().int().min(0),
    /** Identifies exactly the content reported; echoed by `handoff_ack`. */
    tree: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal("handoff_ack"),
    workspaceId: WorkspaceId,
    /** False when `tree` is not the last complete report (stale, partial, or superseded). */
    released: z.boolean(),
  }),
  z.object({ kind: z.literal("discard_worktree"), workspaceId: WorkspaceId, removed: z.boolean() }),
]);

export type RunnerResultBody = z.infer<typeof RunnerResultBody>;

export const RunnerErrorCode = z.enum([
  "invalid_frame",
  "unknown_workspace",
  "path_outside_worktree",
  "not_found",
  "edit_conflict",
  "too_large",
  "pool_full",
  "workspace_busy",
  /** handoff_in refused: the worktree holds changes no complete handoff_out has carried. */
  "unsynced_changes",
  "git_failed",
  "internal",
]);

export type RunnerErrorCode = z.infer<typeof RunnerErrorCode>;

export const RunnerErrorBody = z.object({ code: RunnerErrorCode, message: ErrorMessage });

export type RunnerErrorBody = z.infer<typeof RunnerErrorBody>;

export const ResultFrame = z.discriminatedUnion("ok", [
  z.object({ type: z.literal("result"), id: RequestId, ok: z.literal(true), body: RunnerResultBody }),
  z.object({
    type: z.literal("result"),
    id: RequestId,
    ok: z.literal(false),
    error: RunnerErrorBody,
  }),
]);

// ---------------------------------------------------------------------------
// Frame unions and codec
// ---------------------------------------------------------------------------

export const ServerToRunnerFrame = z.discriminatedUnion("type", [
  HandoffInFrame,
  FileOpFrame,
  ExecRequestFrame,
  CancelFrame,
  HandoffOutFrame,
  HandoffAckFrame,
  DiscardWorktreeFrame,
  ShutdownFrame,
  PingFrame,
  PongFrame,
]);

export type ServerToRunnerFrame = z.infer<typeof ServerToRunnerFrame>;

export const RunnerToServerFrame = z.union([
  HelloFrame,
  ExecOutputFrame,
  ExecResultFrame,
  ResultFrame,
  PingFrame,
  PongFrame,
]);

export type RunnerToServerFrame = z.infer<typeof RunnerToServerFrame>;

export type RunnerFrameParseResult<T> =
  | { readonly ok: true; readonly frame: T }
  | { readonly ok: false; readonly error: string; readonly requestId?: string };

type FrameSchema<T> = z.ZodType<T>;

// Just enough of a frame to answer it: a request id the sender is waiting on.
const RequestIdProbe = z.object({ id: RequestId });

function parseWith<T>(schema: FrameSchema<T>, raw: string): RunnerFrameParseResult<T> {
  let json: unknown;

  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "frame is not valid JSON" };
  }

  const parsed = schema.safeParse(json);

  if (parsed.success) {
    return { ok: true, frame: parsed.data };
  }

  const error = parsed.error.issues.map((issue) => `${issue.path.join(".") || "frame"}: ${issue.message}`).join("; ");
  const probe = RequestIdProbe.safeParse(json);

  // Echo the request id when there is one, so the sender can fail that call
  // instead of waiting for a reply that will never come.
  if (probe.success) {
    return { ok: false, error, requestId: probe.data.id };
  }

  return { ok: false, error };
}

/** Parses one text message sent to the runner. Binary messages are not frames. */
export function parseServerFrame(raw: string): RunnerFrameParseResult<ServerToRunnerFrame> {
  return parseWith(ServerToRunnerFrame, raw);
}

/** Parses one text message sent by the runner. Binary messages are not frames. */
export function parseRunnerFrame(raw: string): RunnerFrameParseResult<RunnerToServerFrame> {
  // Refused unparsed: no JSON.parse runs on input past the ceiling.
  if (raw.length > MAX_RUNNER_FRAME_CHARS) {
    return { ok: false, error: `frame exceeds MAX_RUNNER_FRAME_CHARS (${MAX_RUNNER_FRAME_CHARS})` };
  }

  return parseWith(RunnerToServerFrame, raw);
}

export function encodeRunnerFrame(frame: ServerToRunnerFrame | RunnerToServerFrame): string {
  return JSON.stringify(frame);
}
