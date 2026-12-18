/**
 * Workspace-level roles and lifecycle states.
 *
 * These roles apply across a RunbookAI workspace. Incident assignments are
 * deliberately defined and authorized by the Incident domain separately.
 */

export enum WorkspaceRole {
  Owner = "owner",
  Admin = "admin",
  Member = "member",
}

export const WORKSPACE_ROLES: readonly WorkspaceRole[] = [
  WorkspaceRole.Owner,
  WorkspaceRole.Admin,
  WorkspaceRole.Member,
];

/** Roles that may be granted through an invitation. Ownership is transferred separately. */
export const INVITABLE_WORKSPACE_ROLES: readonly WorkspaceRole[] = [
  WorkspaceRole.Admin,
  WorkspaceRole.Member,
];

export enum WorkspaceMembershipStatus {
  Active = "active",
  Suspended = "suspended",
  Removed = "removed",
}

export enum WorkspaceStatus {
  Active = "active",
  Archived = "archived",
}

export enum WorkspaceInvitationStatus {
  Pending = "pending",
  Accepted = "accepted",
  Expired = "expired",
  Revoked = "revoked",
}
