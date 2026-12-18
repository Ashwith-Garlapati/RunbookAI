import type { WorkspaceRole } from "./WorkspaceRoles.js";
import type {
  WorkspaceForUser,
  WorkspaceOrganizationDetails,
  WorkspaceRecord,
  WorkspaceUpdatePatch,
} from "./WorkspaceTypes.js";

export interface CreateWorkspaceWithOwnerParams {
  name: string;
  slug: string;
  organizationDetails: WorkspaceOrganizationDetails;
  createdByUserId: string;
}

export interface UpdateWorkspaceForMemberParams {
  workspaceId: string;
  actorUserId: string;
  allowedRoles: readonly WorkspaceRole[];
  patch: WorkspaceUpdatePatch;
}

/**
 * Persistence contract for workspace operations.
 *
 * createWithOwner and updateForMember are atomic repository operations.
 * The domain service does not depend on Mongoose or MongoDB sessions.
 */
export interface IWorkspaceRepository {
  createWithOwner(params: CreateWorkspaceWithOwnerParams): Promise<WorkspaceRecord>;
  findForMember(workspaceId: string, userId: string): Promise<WorkspaceForUser | null>;
  listForUser(userId: string): Promise<WorkspaceForUser[]>;
  isSlugAvailable(slug: string, excludingWorkspaceId?: string): Promise<boolean>;
  updateForMember(params: UpdateWorkspaceForMemberParams): Promise<WorkspaceRecord | null>;
}
