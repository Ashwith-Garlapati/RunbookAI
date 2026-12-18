import mongoose, { Schema, type Document } from "mongoose";
import { randomUUID } from "node:crypto";

import type { WorkspaceOrganizationDetails } from "../domains/workspace/WorkspaceTypes.js";
import { WorkspaceStatus } from "../domains/workspace/WorkspaceRoles.js";

export type { WorkspaceOrganizationDetails } from "../domains/workspace/WorkspaceTypes.js";

export interface IWorkspace extends Document {
  name: string;
  slug: string;
  organizationDetails: WorkspaceOrganizationDetails;
  /** Supabase Auth user UUID of the user who created this workspace. */
  createdByUserId: string;
  status: WorkspaceStatus;
  createdAt: Date;
  updatedAt: Date;
}

const OrganizationDetailsSchema = new Schema<WorkspaceOrganizationDetails>(
  {
    website: { type: String, trim: true, maxlength: 2048 },
    industry: { type: String, trim: true, maxlength: 120 },
    companySize: { type: String, trim: true, maxlength: 80 },
  },
  { _id: false, id: false },
);

const WorkspaceSchema = new Schema<IWorkspace>(
  {
    _id: { type: String, default: randomUUID },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 63,
      match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    },
    organizationDetails: {
      type: OrganizationDetailsSchema,
      default: () => ({}),
    },
    createdByUserId: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: Object.values(WorkspaceStatus),
      default: WorkspaceStatus.Active,
      required: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  },
);

// Slugs are workspace-wide identifiers and must be unique after normalization.
WorkspaceSchema.index(
  { slug: 1 },
  { unique: true, name: "uniq_workspace_slug" },
);

WorkspaceSchema.index(
  { createdByUserId: 1, status: 1 },
  { name: "idx_workspace_creator_status" },
);

export const WorkspaceModel = mongoose.model<IWorkspace>("Workspace", WorkspaceSchema);
