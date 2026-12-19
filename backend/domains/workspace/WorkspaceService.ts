import {
  WorkspaceRole,
  WorkspaceMembershipStatus,
  WorkspaceStatus,
} from "./WorkspaceRoles.js";
import {
  WorkspaceNotFoundError,
  WorkspaceSlugConflictError,
  WorkspaceValidationError,
} from "./WorkspaceErrors.js";
import type { IWorkspaceRepository } from "./WorkspaceRepository.js";
import type {
  WorkspaceForUser,
  WorkspaceOrganizationDetails,
  WorkspaceOrganizationDetailsPatch,
  WorkspaceRecord,
  WorkspaceUpdatePatch,
} from "./WorkspaceTypes.js";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MIN_LENGTH = 2;
const NAME_MAX_LENGTH = 100;
const SLUG_MAX_LENGTH = 63;

export interface CreateWorkspaceInput {
  name: string;
  slug: string;
  createdByUserId: string;
  organizationDetails?: WorkspaceOrganizationDetails;
}

export interface UpdateWorkspaceInput {
  workspaceId: string;
  actorUserId: string;
  name?: string;
  slug?: string;
  organizationDetails?: WorkspaceOrganizationDetailsPatch;
}

export class WorkspaceService {
  constructor(private readonly repository: IWorkspaceRepository) {}

  async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
    const createdByUserId = this.requiredId(input.createdByUserId, "createdByUserId");
    const name = this.normalizeName(input.name);
    const slug = this.normalizeSlug(input.slug);
    const organizationDetails = this.normalizeOrganizationDetails(input.organizationDetails ?? {});

    if (!(await this.repository.isSlugAvailable(slug))) {
      throw new WorkspaceSlugConflictError();
    }

    // The repository creates the workspace and its initial OWNER membership
    // in one MongoDB transaction. The service never creates one without the other.
    return this.repository.createWithOwner({
      name,
      slug,
      organizationDetails,
      createdByUserId,
    });
  }

  async getWorkspace(workspaceId: string, actorUserId: string): Promise<WorkspaceForUser> {
    const id = this.requiredId(workspaceId, "workspaceId");
    const userId = this.requiredId(actorUserId, "actorUserId");
    const result = await this.repository.findForMember(id, userId);
    if (!result || result.workspace.status !== WorkspaceStatus.Active) {
      throw new WorkspaceNotFoundError();
    }
    if (result.membershipStatus === WorkspaceMembershipStatus.Suspended || result.membershipStatus === WorkspaceMembershipStatus.Removed) {
      throw new WorkspaceNotFoundError();
    }
    return result;
  }

  async listWorkspacesForUser(actorUserId: string): Promise<WorkspaceForUser[]> {
    const userId = this.requiredId(actorUserId, "actorUserId");
    const workspaces = await this.repository.listForUser(userId);
    return workspaces.filter(
      (entry) =>
        entry.workspace.status === WorkspaceStatus.Active &&
        entry.membershipStatus === WorkspaceMembershipStatus.Active,
    );
  }

  async isSlugAvailable(slugInput: string, excludingWorkspaceId?: string): Promise<boolean> {
    const slug = this.normalizeSlug(slugInput);
    const excludeId = excludingWorkspaceId
      ? this.requiredId(excludingWorkspaceId, "excludingWorkspaceId")
      : undefined;
    return this.repository.isSlugAvailable(slug, excludeId);
  }

  async updateWorkspace(input: UpdateWorkspaceInput): Promise<WorkspaceRecord> {
    const workspaceId = this.requiredId(input.workspaceId, "workspaceId");
    const actorUserId = this.requiredId(input.actorUserId, "actorUserId");
    const patch: WorkspaceUpdatePatch = {};

    if (input.name !== undefined) patch.name = this.normalizeName(input.name);
    if (input.slug !== undefined) patch.slug = this.normalizeSlug(input.slug);

    if (input.organizationDetails !== undefined) {
      patch.organizationDetails = this.normalizeOrganizationDetailsPatch(input.organizationDetails);
    }

    if (Object.keys(patch).length === 0) {
      throw new WorkspaceValidationError("At least one workspace field must be provided");
    }

    // Workspace Owner/Admin can edit workspace details. Changing the stable
    // workspace slug is restricted to the Owner.
    const allowedRoles =
      patch.slug !== undefined
        ? [WorkspaceRole.Owner]
        : [WorkspaceRole.Owner, WorkspaceRole.Admin];

    const updated = await this.repository.updateForMember({
      workspaceId,
      actorUserId,
      allowedRoles,
      patch,
    });

    if (!updated) throw new WorkspaceNotFoundError();
    return updated;
  }

  private requiredId(value: string, field: string): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new WorkspaceValidationError(`${field} is required`);
    }
    return value.trim();
  }

  private normalizeName(value: string): string {
    if (typeof value !== "string") {
      throw new WorkspaceValidationError("Workspace name is required");
    }
    const normalized = value.trim();
    if (normalized.length < NAME_MIN_LENGTH || normalized.length > NAME_MAX_LENGTH) {
      throw new WorkspaceValidationError(
        `Workspace name must be between ${NAME_MIN_LENGTH} and ${NAME_MAX_LENGTH} characters`,
      );
    }
    return normalized;
  }

  private normalizeSlug(value: string): string {
    if (typeof value !== "string") {
      throw new WorkspaceValidationError("Workspace slug is required");
    }
    const normalized = value.trim().toLowerCase();
    if (normalized.length === 0 || normalized.length > SLUG_MAX_LENGTH || !SLUG_PATTERN.test(normalized)) {
      throw new WorkspaceValidationError(
        "Workspace slug must be 1-63 characters and contain only lowercase letters, numbers, and single hyphens",
      );
    }
    return normalized;
  }

  private normalizeOrganizationDetails(
    details: WorkspaceOrganizationDetails,
  ): WorkspaceOrganizationDetails {
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      throw new WorkspaceValidationError("Organization details must be an object");
    }
    const normalized: WorkspaceOrganizationDetails = {};
    if (details.website !== undefined) {
      if (typeof details.website !== "string") throw new WorkspaceValidationError("Website must be a string");
      const website = details.website.trim();
      if (website.length > 2048) throw new WorkspaceValidationError("Website must be 2048 characters or fewer");
      if (website) normalized.website = website;
    }
    if (details.industry !== undefined) {
      if (typeof details.industry !== "string") throw new WorkspaceValidationError("Industry must be a string");
      const industry = details.industry.trim();
      if (industry.length > 120) throw new WorkspaceValidationError("Industry must be 120 characters or fewer");
      if (industry) normalized.industry = industry;
    }
    if (details.companySize !== undefined) {
      if (typeof details.companySize !== "string") throw new WorkspaceValidationError("Company size must be a string");
      const companySize = details.companySize.trim();
      if (companySize.length > 80) throw new WorkspaceValidationError("Company size must be 80 characters or fewer");
      if (companySize) normalized.companySize = companySize;
    }
    return normalized;
  }

  private normalizeOrganizationDetailsPatch(
    details: WorkspaceOrganizationDetailsPatch,
  ): WorkspaceOrganizationDetailsPatch {
    if (!details || typeof details !== "object" || Array.isArray(details)) {
      throw new WorkspaceValidationError("Organization details must be an object");
    }
    const normalized: WorkspaceOrganizationDetailsPatch = {};
    if (details.website !== undefined) {
      if (details.website !== null && typeof details.website !== "string") {
        throw new WorkspaceValidationError("Website must be a string or null");
      }
      const website = details.website === null ? null : details.website.trim();
      if (website !== null && website.length > 2048) {
        throw new WorkspaceValidationError("Website must be 2048 characters or fewer");
      }
      normalized.website = website;
    }
    if (details.industry !== undefined) {
      if (details.industry !== null && typeof details.industry !== "string") {
        throw new WorkspaceValidationError("Industry must be a string or null");
      }
      const industry = details.industry === null ? null : details.industry.trim();
      if (industry !== null && industry.length > 120) {
        throw new WorkspaceValidationError("Industry must be 120 characters or fewer");
      }
      normalized.industry = industry;
    }
    if (details.companySize !== undefined) {
      if (details.companySize !== null && typeof details.companySize !== "string") {
        throw new WorkspaceValidationError("Company size must be a string or null");
      }
      const companySize = details.companySize === null ? null : details.companySize.trim();
      if (companySize !== null && companySize.length > 80) {
        throw new WorkspaceValidationError("Company size must be 80 characters or fewer");
      }
      normalized.companySize = companySize;
    }
    if (Object.keys(normalized).length === 0) {
      throw new WorkspaceValidationError("At least one organization detail must be provided");
    }
    return normalized;
  }
}
