import { MAX_ERROR_MESSAGE_CHARS, type RunnerErrorBody, type RunnerErrorCode } from "@devspace/core";
import { ContainmentError } from "./paths.ts";
import { GitError } from "./git.ts";

/** An error the server should see with a protocol error code. */
export class RunnerError extends Error {
  readonly code: RunnerErrorCode;

  constructor(code: RunnerErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Maps a failure to the protocol's error body. Callers normalize caught values to Error first. */
export function toProtocolError(error: Error): RunnerErrorBody {
  const body = classify(error);

  return { code: body.code, message: body.message.slice(0, MAX_ERROR_MESSAGE_CHARS) };
}

function classify(error: Error): RunnerErrorBody {
  if (error instanceof RunnerError) {
    return { code: error.code, message: error.message };
  }

  if (error instanceof ContainmentError) {
    return { code: "path_outside_worktree", message: error.message };
  }

  if (error instanceof GitError) {
    return { code: "git_failed", message: error.message };
  }

  // SAFETY: Node's fs errors are ErrnoException; on any other Error `code` is simply undefined.
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return { code: "not_found", message: error.message };
  }

  return { code: "internal", message: error.message };
}
