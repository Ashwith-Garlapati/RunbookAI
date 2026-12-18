import mongoose, { Schema, type Document } from "mongoose";
import { randomUUID } from "node:crypto";

import {
  WorkspaceMembershipStatus,
  WorkspaceRole,
} from "../domains/workspace/WorkspaceRoles.js";

export interface IWorkspaceMembership extends Document {
  workspaceId: string;
  /** Supabase Auth user UUID. */
  userId: string;
  role: WorkspaceRole;
  status: WorkspaceMembershipStatus;
  joinedAt: Date;
  invitedByUserId?: string;
  /** Incremented during authorized workspace mutations to serialize against membership revocation. */
  authorizationVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

const WorkspaceMembershipSchema = new Schema<IWorkspaceMembership>(
  {
    _id: { type: String, default: randomUUID },
    workspaceId: { type: String, required: true, trim: true },
    userId: { type: String, required: true, trim: true },
    role: {
      type: String,
      enum: Object.values(WorkspaceRole),
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(WorkspaceMembershipStatus),
      default: WorkspaceMembershipStatus.Active,
      required: true,
    },
    joinedAt: { type: Date, default: Date.now, required: true },
    invitedByUserId: { type: String, trim: true },
    authorizationVersion: { type: Number, default: 0, min: 0, required: true },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// A user has one membership record per workspace. Removed/suspended records
// are reactivated instead of duplicated if the user rejoins.
WorkspaceMembershipSchema.index(
  { workspaceId: 1, userId: 1 },
  { unique: true, name: "uniq_workspace_membership" },
);

// This enforces at most one active Owner. WorkspaceService must additionally
// prevent demoting/removing the final active Owner.
WorkspaceMembershipSchema.index(
  { workspaceId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      role: WorkspaceRole.Owner,
      status: WorkspaceMembershipStatus.Active,
    },
    name: "uniq_active_workspace_owner",
  },
);

WorkspaceMembershipSchema.index(
  { userId: 1, status: 1 },
  { name: "idx_membership_user_status" },
);

WorkspaceMembershipSchema.index(
  { workspaceId: 1, status: 1, role: 1 },
  { name: "idx_membership_workspace_status_role" },
);

export const WorkspaceMembershipModel = mongoose.model<IWorkspaceMembership>(
  "WorkspaceMembership",
  WorkspaceMembershipSchema,
);
