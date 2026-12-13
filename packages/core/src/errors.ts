import { Data } from "effect";

export class WorkspaceNotFoundError extends Data.TaggedError("WorkspaceNotFoundError")<{
  readonly workspaceId: string;
  readonly message: string;
}> {}

export class FileNotFoundError extends Data.TaggedError("FileNotFoundError")<{
  readonly path: string;
  readonly message: string;
}> {}

export class EditConflictError extends Data.TaggedError("EditConflictError")<{
  readonly path: string;
  readonly message: string;
}> {}

export class PathTraversalError extends Data.TaggedError("PathTraversalError")<{
  readonly path: string;
  readonly message: string;
}> {}

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly status?: number;
  readonly operation: string;
  readonly message: string;
}> {}

export class VerifyError extends Data.TaggedError("VerifyError")<{
  readonly runId?: string;
  readonly message: string;
}> {}

export class AuthError extends Data.TaggedError("AuthError")<{
  readonly message: string;
}> {}

export class PermissionError extends Data.TaggedError("PermissionError")<{
  readonly action: string;
  readonly message: string;
}> {}

export type DevSpaceError =
  | WorkspaceNotFoundError
  | FileNotFoundError
  | EditConflictError
  | PathTraversalError
  | GitHubApiError
  | VerifyError
  | AuthError
  | PermissionError;
