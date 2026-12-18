import mongoose, { Schema, type Document } from "mongoose";
import { randomUUID } from "node:crypto";

import {
  INVITABLE_WORKSPACE_ROLES,
  WorkspaceInvitationStatus,
  WorkspaceRole,
} from "../domains/workspace/WorkspaceRoles.js";

export type WorkspaceInvitationRole = WorkspaceRole.Admin | WorkspaceRole.Member;

export interface IWorkspaceInvitation extends Document {
  workspaceId: string;
  email: string;
  normalizedEmail: string;
  role: WorkspaceInvitationRole;
  invitedByUserId: string;
  /** Digest of a one-time invitation token. The raw token is never persisted. */
  tokenHash: string;
  status: WorkspaceInvitationStatus;
  expiresAt: Date;
  acceptedAt?: Date;
  acceptedByUserId?: string;
  revokedAt?: Date;
  revokedByUserId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const WorkspaceInvitationSchema = new Schema<IWorkspaceInvitation>(
  {
    _id: { type: String, default: randomUUID },
    workspaceId: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, maxlength: 320 },
    normalizedEmail: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 320,
    },
    role: {
      type: String,
      enum: INVITABLE_WORKSPACE_ROLES,
      required: true,
    },
    invitedByUserId: { type: String, required: true, trim: true },
    tokenHash: { type: String, required: true, select: false },
    status: {
      type: String,
      enum: Object.values(WorkspaceInvitationStatus),
      default: WorkspaceInvitationStatus.Pending,
      required: true,
    },
    expiresAt: { type: Date, required: true },
    acceptedAt: { type: Date },
    acceptedByUserId: { type: String, trim: true },
    revokedAt: { type: Date },
    revokedByUserId: { type: String, trim: true },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

WorkspaceInvitationSchema.index(
  { tokenHash: 1 },
  { unique: true, name: "uniq_workspace_invitation_token_hash" },
);

// One pending invitation for an email per workspace. Historical accepted,
// expired, and revoked invitations remain stored for audit purposes.
WorkspaceInvitationSchema.index(
  { workspaceId: 1, normalizedEmail: 1 },
  {
    unique: true,
    partialFilterExpression: { status: WorkspaceInvitationStatus.Pending },
    name: "uniq_pending_workspace_invitation_email",
  },
);

WorkspaceInvitationSchema.index(
  { workspaceId: 1, status: 1, createdAt: -1 },
  { name: "idx_workspace_invitations_status_created" },
);

// Intentionally not a TTL index: expiration is handled by the service so
// invitation status and history are retained.
WorkspaceInvitationSchema.index(
  { expiresAt: 1 },
  { name: "idx_workspace_invitation_expiry" },
);

export const WorkspaceInvitationModel = mongoose.model<IWorkspaceInvitation>(
  "WorkspaceInvitation",
  WorkspaceInvitationSchema,
);
