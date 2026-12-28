import type { AnyTool } from "@remcod/tools";

export type WorkspaceOperation = "list" | "read" | "search" | "write" | "patch";
export interface WorkspaceAuthorizationRequest {
  readonly operation: WorkspaceOperation;
  readonly path: string;
  readonly phase: "start" | "result" | "commit";
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly expectedSha256?: string | null;
  readonly resultSha256?: string;
}

export interface WorkspaceToolOptions {
  /** Operator-supplied canonical absolute Linux path to a private isolated checkout. */
  readonly root: string;
  readonly sessionId: string;
  readonly readPaths: readonly string[];
  /** A subset of readPaths. Omit for read-only tools. */
  readonly writePaths?: readonly string[];
  /** Synchronous trusted, fail-closed authorization, rechecked before a result or commit. */
  readonly authorize: (request: WorkspaceAuthorizationRequest) => boolean;
}

export type WorkspaceToolErrorCode =
  | "WORKSPACE_DENIED"
  | "WORKSPACE_NOT_FOUND"
  | "WORKSPACE_CONFLICT"
  | "WORKSPACE_BUSY"
  | "WORKSPACE_UNSUPPORTED"
  | "WORKSPACE_IO_FAILURE";

export class WorkspaceToolError extends Error {
  readonly code: WorkspaceToolErrorCode;
  readonly retryable: false;
  constructor(code: WorkspaceToolErrorCode);
}

export function createWorkspaceTools(
  options: WorkspaceToolOptions,
): Promise<readonly AnyTool[]>;
