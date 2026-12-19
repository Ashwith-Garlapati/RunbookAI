import type { WorkspaceInvitationRole } from "../../models/WorkspaceInvitation.model.js";
import type { WorkspaceInvitationStatus } from "./WorkspaceRoles.js";

export interface WorkspaceInvitationRecord {
  id: string;
  workspaceId: string;
  email: string;
  role: WorkspaceInvitationRole;
  invitedByUserId: string;
  status: WorkspaceInvitationStatus;
  expiresAt: Date;
  acceptedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateWorkspaceInvitationParams {
  workspaceId: string;
  actorUserId: string;
  email: string;
  normalizedEmail: string;
  role: WorkspaceInvitationRole;
  tokenHash: string;
  expiresAt: Date;
}

export interface AcceptWorkspaceInvitationParams {
  tokenHash: string;
  acceptedByUserId: string;
  normalizedEmail: string;
}

export interface IWorkspaceInvitationRepository {
  createForMember(params: CreateWorkspaceInvitationParams): Promise<WorkspaceInvitationRecord>;
  listForMember(workspaceId: string, actorUserId: string): Promise<WorkspaceInvitationRecord[]>;
  revokeForMember(workspaceId: string, invitationId: string, actorUserId: string): Promise<WorkspaceInvitationRecord | null>;
  accept(params: AcceptWorkspaceInvitationParams): Promise<{
    workspaceId: string;
    workspaceName: string;
    role: WorkspaceInvitationRole;
  }>;
}
