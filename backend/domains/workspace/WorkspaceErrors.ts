export type WorkspaceErrorCode =
  | "WORKSPACE_VALIDATION"
  | "WORKSPACE_NOT_FOUND"
  | "WORKSPACE_ACCESS_DENIED"
  | "WORKSPACE_SLUG_CONFLICT"
  | "WORKSPACE_PERSISTENCE"
  | "WORKSPACE_INVITATION_NOT_FOUND"
  | "WORKSPACE_INVITATION_CONFLICT";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export class WorkspaceValidationError extends WorkspaceError {
  constructor(message: string) {
    super("WORKSPACE_VALIDATION", message);
    this.name = "WorkspaceValidationError";
  }
}

export class WorkspaceNotFoundError extends WorkspaceError {
  constructor() {
    // Avoid revealing whether a workspace exists when the caller is not a member.
    super("WORKSPACE_NOT_FOUND", "Workspace not found");
    this.name = "WorkspaceNotFoundError";
  }
}

export class WorkspaceAccessDeniedError extends WorkspaceError {
  constructor(message = "You do not have permission to perform this workspace operation") {
    super("WORKSPACE_ACCESS_DENIED", message);
    this.name = "WorkspaceAccessDeniedError";
  }
}

export class WorkspaceSlugConflictError extends WorkspaceError {
  constructor() {
    super("WORKSPACE_SLUG_CONFLICT", "That workspace URL is already in use");
    this.name = "WorkspaceSlugConflictError";
  }
}

export class WorkspaceInvitationNotFoundError extends WorkspaceError {
  constructor() {
    super("WORKSPACE_INVITATION_NOT_FOUND", "Invitation not found or expired");
    this.name = "WorkspaceInvitationNotFoundError";
  }
}

export class WorkspaceInvitationConflictError extends WorkspaceError {
  constructor(message = "An active invitation or membership already exists for this email") {
    super("WORKSPACE_INVITATION_CONFLICT", message);
    this.name = "WorkspaceInvitationConflictError";
  }
}

export class WorkspacePersistenceError extends WorkspaceError {
  constructor(message = "Workspace data could not be saved") {
    super("WORKSPACE_PERSISTENCE", message);
    this.name = "WorkspacePersistenceError";
  }
}
