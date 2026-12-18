import { describe, expect, it, vi } from "vitest";

import {
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceStatus,
} from "../domains/workspace/WorkspaceRoles.js";
import {
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError,
  WorkspaceSlugConflictError,
  WorkspaceValidationError,
} from "../domains/workspace/WorkspaceErrors.js";
import type { IWorkspaceRepository, UpdateWorkspaceForMemberParams } from "../domains/workspace/WorkspaceRepository.js";
import type { WorkspaceForUser, WorkspaceOrganizationDetails, WorkspaceRecord } from "../domains/workspace/WorkspaceTypes.js";
import { WorkspaceService } from "../domains/workspace/WorkspaceService.js";

class InMemoryWorkspaceRepository implements IWorkspaceRepository {
  readonly records = new Map<string, WorkspaceRecord>();
  readonly memberships = new Map<string, WorkspaceForUser>();
  readonly createWithOwner = vi.fn(async (params: {
    name: string;
    slug: string;
    organizationDetails: WorkspaceOrganizationDetails;
    createdByUserId: string;
  }): Promise<WorkspaceRecord> => {
    const now = new Date();
    const workspace: WorkspaceRecord = {
      id: "workspace-1",
      name: params.name,
      slug: params.slug,
      organizationDetails: { ...params.organizationDetails },
      createdByUserId: params.createdByUserId,
      status: WorkspaceStatus.Active,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(workspace.id, workspace);
    this.memberships.set(`${workspace.id}:${params.createdByUserId}`, {
      workspace,
      role: WorkspaceRole.Owner,
      status: WorkspaceMembershipStatus.Active,
      joinedAt: now,
    });
    return workspace;
  });

  async findForMember(workspaceId: string, userId: string): Promise<WorkspaceForUser | null> {
    return this.memberships.get(`${workspaceId}:${userId}`) ?? null;
  }

  async listForUser(userId: string): Promise<WorkspaceForUser[]> {
    return [...this.memberships.values()].filter((entry) =>
      [...this.memberships.entries()].some(
        ([key, value]) => key.endsWith(`:${userId}`) && value === entry,
      ),
    );
  }

  async isSlugAvailable(slug: string, excludingWorkspaceId?: string): Promise<boolean> {
    return ![...this.records.values()].some(
      (workspace) => workspace.slug === slug && workspace.id !== excludingWorkspaceId,
    );
  }

  async updateForMember(params: UpdateWorkspaceForMemberParams): Promise<WorkspaceRecord | null> {
    const membership = this.memberships.get(`${params.workspaceId}:${params.actorUserId}`);
    if (!membership || membership.status !== WorkspaceMembershipStatus.Active) {
      throw new WorkspaceAccessDeniedError();
    }
    if (!params.allowedRoles.includes(membership.role)) throw new WorkspaceAccessDeniedError();

    const current = this.records.get(params.workspaceId);
    if (!current) return null;

    const next: WorkspaceRecord = {
      ...current,
      ...(params.patch.name !== undefined ? { name: params.patch.name } : {}),
      ...(params.patch.slug !== undefined ? { slug: params.patch.slug } : {}),
      organizationDetails: { ...current.organizationDetails },
      updatedAt: new Date(),
    };

    if (params.patch.organizationDetails) {
      for (const key of ["website", "industry", "companySize"] as const) {
        const value = params.patch.organizationDetails[key];
        if (value === undefined) continue;
        if (value === null || value === "") delete next.organizationDetails[key];
        else next.organizationDetails[key] = value;
      }
    }

    this.records.set(next.id, next);
    this.memberships.set(`${next.id}:${params.actorUserId}`, {
      ...membership,
      workspace: next,
    });
    return next;
  }
}

function makeMember(
  workspace: WorkspaceRecord,
  userId: string,
  role: WorkspaceRole,
  status = WorkspaceMembershipStatus.Active,
): WorkspaceForUser {
  return {
    workspace,
    role,
    status,
    joinedAt: new Date(),
  };
}

describe("WorkspaceService", () => {
  it("creates a workspace with normalized name and slug and delegates atomic owner creation", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);

    const created = await service.createWorkspace({
      name: "  Acme Engineering  ",
      slug: "Acme-Engineering",
      createdByUserId: "supabase-user-1",
      organizationDetails: { industry: "  Software  " },
    });

    expect(created.name).toBe("Acme Engineering");
    expect(created.slug).toBe("acme-engineering");
    expect(created.organizationDetails.industry).toBe("Software");
    expect(repository.createWithOwner).toHaveBeenCalledWith({
      name: "Acme Engineering",
      slug: "acme-engineering",
      organizationDetails: { industry: "Software" },
      createdByUserId: "supabase-user-1",
    });
    expect(repository.memberships.get("workspace-1:supabase-user-1")?.role).toBe(WorkspaceRole.Owner);
  });

  it("rejects invalid workspace names, slugs, and missing creator identities", async () => {
    const service = new WorkspaceService(new InMemoryWorkspaceRepository());

    await expect(service.createWorkspace({
      name: "A",
      slug: "a",
      createdByUserId: "user-1",
    })).rejects.toBeInstanceOf(WorkspaceValidationError);

    await expect(service.createWorkspace({
      name: "Acme",
      slug: "not a valid slug",
      createdByUserId: "user-1",
    })).rejects.toBeInstanceOf(WorkspaceValidationError);

    await expect(service.createWorkspace({
      name: "Acme",
      slug: "acme",
      createdByUserId: " ",
    })).rejects.toBeInstanceOf(WorkspaceValidationError);
  });

  it("reports an existing slug before attempting creation", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);
    await service.createWorkspace({ name: "Acme", slug: "acme", createdByUserId: "user-1" });

    await expect(
      service.createWorkspace({ name: "Acme 2", slug: "ACME", createdByUserId: "user-2" }),
    ).rejects.toBeInstanceOf(WorkspaceSlugConflictError);
    expect(repository.createWithOwner).toHaveBeenCalledTimes(1);
  });

  it("returns a workspace only to an active member", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);
    const workspace = await service.createWorkspace({
      name: "Acme",
      slug: "acme",
      createdByUserId: "owner-1",
    });

    expect((await service.getWorkspace(workspace.id, "owner-1")).role).toBe(WorkspaceRole.Owner);
    await expect(service.getWorkspace(workspace.id, "stranger")).rejects.toBeInstanceOf(WorkspaceNotFoundError);
  });

  it("lists only active workspaces with active memberships", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);
    const workspace = await service.createWorkspace({
      name: "Acme",
      slug: "acme",
      createdByUserId: "owner-1",
    });
    repository.memberships.set("workspace-archived:user-1", makeMember({
      ...workspace,
      id: "workspace-archived",
      status: WorkspaceStatus.Archived,
    }, "user-1", WorkspaceRole.Member));
    repository.memberships.set("workspace-removed:user-1", makeMember({
      ...workspace,
      id: "workspace-removed",
    }, "user-1", WorkspaceRole.Member, WorkspaceMembershipStatus.Removed));

    const listed = await service.listWorkspacesForUser("user-1");
    expect(listed).toHaveLength(0);
    expect(await service.listWorkspacesForUser("owner-1")).toHaveLength(1);
  });

  it("allows Admin to update details but reserves slug changes for Owner", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);
    const workspace = await service.createWorkspace({
      name: "Acme",
      slug: "acme",
      createdByUserId: "owner-1",
    });
    repository.memberships.set(
      `${workspace.id}:admin-1`,
      makeMember(workspace, "admin-1", WorkspaceRole.Admin),
    );

    const updated = await service.updateWorkspace({
      workspaceId: workspace.id,
      actorUserId: "admin-1",
      name: "Acme Engineering",
      organizationDetails: { industry: "Software" },
    });
    expect(updated.name).toBe("Acme Engineering");
    expect(updated.organizationDetails.industry).toBe("Software");

    await expect(service.updateWorkspace({
      workspaceId: workspace.id,
      actorUserId: "admin-1",
      slug: "acme-platform",
    })).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);

    const ownerSlugUpdate = await service.updateWorkspace({
      workspaceId: workspace.id,
      actorUserId: "owner-1",
      slug: "acme-platform",
    });
    expect(ownerSlugUpdate.slug).toBe("acme-platform");
  });

  it("allows organization detail fields to be cleared explicitly", async () => {
    const repository = new InMemoryWorkspaceRepository();
    const service = new WorkspaceService(repository);
    const workspace = await service.createWorkspace({
      name: "Acme",
      slug: "acme",
      createdByUserId: "owner-1",
      organizationDetails: { industry: "Software" },
    });

    const updated = await service.updateWorkspace({
      workspaceId: workspace.id,
      actorUserId: "owner-1",
      organizationDetails: { industry: null },
    });
    expect(updated.organizationDetails.industry).toBeUndefined();
  });
});
