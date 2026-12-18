import type {
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceStatus,
} from "./WorkspaceRoles.js";

export interface WorkspaceOrganizationDetails {
  website?: string;
  industry?: string;
  companySize?: string;
}

export interface WorkspaceOrganizationDetailsPatch {
  website?: string | null;
  industry?: string | null;
  companySize?: string | null;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  slug: string;
  organizationDetails: WorkspaceOrganizationDetails;
  createdByUserId: string;
  status: WorkspaceStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface WorkspaceMembershipRecord {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  status: WorkspaceMembershipStatus;
  joinedAt: Date;
}

export interface WorkspaceForUser {
  workspace: WorkspaceRecord;
  role: WorkspaceRole;
  membershipStatus: WorkspaceMembershipStatus;
  joinedAt: Date;
}

export interface WorkspaceUpdatePatch {
  name?: string;
  slug?: string;
  organizationDetails?: WorkspaceOrganizationDetailsPatch;
}
