import { createHash, randomBytes } from "node:crypto";

import { WorkspaceInvitationConflictError, WorkspaceValidationError } from "./WorkspaceErrors.js";
import type { IWorkspaceInvitationRepository, WorkspaceInvitationRecord } from "./WorkspaceInvitationRepository.js";
import type { WorkspaceInvitationRole } from "../../models/WorkspaceInvitation.model.js";
import { WorkspaceRole } from "./WorkspaceRoles.js";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface CreateWorkspaceInvitationInput {
  workspaceId: string;
  actorUserId: string;
  email: string;
  role: unknown;
}

export class WorkspaceInvitationService {
  constructor(private readonly repository: IWorkspaceInvitationRepository) {}

  async createInvitation(input: CreateWorkspaceInvitationInput): Promise<{
    invitation: WorkspaceInvitationRecord;
    token: string;
  }> {
    const workspaceId = this.required(input.workspaceId, "workspaceId");
    const actorUserId = this.required(input.actorUserId, "actorUserId");
    const email = this.normalizeEmail(input.email);

    if (input.role !== WorkspaceRole.Admin && input.role !== WorkspaceRole.Member) {
      throw new WorkspaceValidationError("Invitation role must be admin or member");
    }

    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

    const invitation = await this.repository.createForMember({
      workspaceId,
      actorUserId,
      email,
      normalizedEmail: email,
      role: input.role as WorkspaceInvitationRole,
      tokenHash,
      expiresAt,
    });

    return { invitation, token };
  }

  async listInvitations(workspaceId: string, actorUserId: string): Promise<WorkspaceInvitationRecord[]> {
    return this.repository.listForMember(
      this.required(workspaceId, "workspaceId"),
      this.required(actorUserId, "actorUserId"),
    );
  }

  async revokeInvitation(
    workspaceId: string,
    invitationId: string,
    actorUserId: string,
  ): Promise<WorkspaceInvitationRecord> {
    const invitation = await this.repository.revokeForMember(
      this.required(workspaceId, "workspaceId"),
      this.required(invitationId, "invitationId"),
      this.required(actorUserId, "actorUserId"),
    );
    if (!invitation) throw new WorkspaceInvitationConflictError("Only pending invitations can be revoked");
    return invitation;
  }

  async acceptInvitation(input: {
    token: string;
    acceptedByUserId: string;
    email: string;
  }): Promise<{ workspaceId: string; workspaceName: string; role: WorkspaceInvitationRole }> {
    const token = this.required(input.token, "token");
    if (token.length < 32 || token.length > 256) {
      throw new WorkspaceValidationError("Invitation token is invalid");
    }

    const normalizedEmail = this.normalizeEmail(input.email);
    const tokenHash = createHash("sha256").update(token).digest("hex");

    return this.repository.accept({
      tokenHash,
      acceptedByUserId: this.required(input.acceptedByUserId, "acceptedByUserId"),
      normalizedEmail,
    });
  }

  normalizeEmail(value: string): string {
    if (typeof value !== "string") throw new WorkspaceValidationError("A valid email address is required");
    const email = value.trim().toLowerCase();
    if (email.length < 6 || email.length > 320 || !EMAIL_PATTERN.test(email)) {
      throw new WorkspaceValidationError("Enter a valid email address");
    }
    return email;
  }

  private required(value: string, field: string): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new WorkspaceValidationError(`${field} is required`);
    }
    return value.trim();
  }
}
