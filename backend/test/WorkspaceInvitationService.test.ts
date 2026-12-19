import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkspaceInvitationConflictError, WorkspaceValidationError } from "../domains/workspace/WorkspaceErrors.js";
import type {
  AcceptWorkspaceInvitationParams,
  CreateWorkspaceInvitationParams,
  IWorkspaceInvitationRepository,
  WorkspaceInvitationRecord,
} from "../domains/workspace/WorkspaceInvitationRepository.js";
import { WorkspaceInvitationService } from "../domains/workspace/WorkspaceInvitationService.js";
import { WorkspaceInvitationStatus, WorkspaceRole } from "../domains/workspace/WorkspaceRoles.js";

class InMemoryWorkspaceInvitationRepository implements IWorkspaceInvitationRepository {
  createParams: CreateWorkspaceInvitationParams | null = null;
  acceptParams: AcceptWorkspaceInvitationParams | null = null;
  records: WorkspaceInvitationRecord[] = [];
  createForMember = vi.fn(async (params: CreateWorkspaceInvitationParams) => {
    this.createParams = params;
    const now = new Date();
    const record: WorkspaceInvitationRecord = {
      id: "invitation-1",
      workspaceId: params.workspaceId,
      email: params.email,
      role: params.role,
      invitedByUserId: params.actorUserId,
      status: WorkspaceInvitationStatus.Pending,
      expiresAt: params.expiresAt,
      createdAt: now,
      updatedAt: now,
    };
    this.records.unshift(record);
    return record;
  });
  listForMember = vi.fn(async () => this.records);
  revokeForMember = vi.fn(async (_workspaceId: string, invitationId: string) => {
    const record = this.records.find((item) => item.id === invitationId);
    if (!record || record.status !== WorkspaceInvitationStatus.Pending) return null;
    const revoked = { ...record, status: WorkspaceInvitationStatus.Revoked };
    this.records = this.records.map((item) => item.id === invitationId ? revoked : item);
    return revoked;
  });
  accept = vi.fn(async (params: AcceptWorkspaceInvitationParams) => {
    this.acceptParams = params;
    return { workspaceId: "workspace-1", workspaceName: "Acme", role: WorkspaceRole.Member };
  });
}

describe("WorkspaceInvitationService", () => {
  let repository: InMemoryWorkspaceInvitationRepository;
  let service: WorkspaceInvitationService;

  beforeEach(() => {
    repository = new InMemoryWorkspaceInvitationRepository();
    service = new WorkspaceInvitationService(repository);
  });

  it("normalizes the invitee email and persists only a hash of the one-time token", async () => {
    const result = await service.createInvitation({
      workspaceId: " workspace-1 ",
      actorUserId: " owner-1 ",
      email: " Teammate@Example.com ",
      role: WorkspaceRole.Admin,
    });

    expect(result.invitation.email).toBe("teammate@example.com");
    expect(result.invitation.role).toBe(WorkspaceRole.Admin);
    expect(result.token).toHaveLength(43);
    expect(repository.createParams?.normalizedEmail).toBe("teammate@example.com");
    expect(repository.createParams?.tokenHash).not.toBe(result.token);
    expect(repository.createParams?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(repository.createParams?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);
  });

  it("does not allow Owner to be granted by invitation", async () => {
    await expect(service.createInvitation({
      workspaceId: "workspace-1",
      actorUserId: "owner-1",
      email: "teammate@example.com",
      role: WorkspaceRole.Owner,
    })).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(repository.createForMember).not.toHaveBeenCalled();
  });

  it("rejects invalid email addresses before persistence", async () => {
    await expect(service.createInvitation({
      workspaceId: "workspace-1",
      actorUserId: "owner-1",
      email: "not-an-email",
      role: WorkspaceRole.Member,
    })).rejects.toBeInstanceOf(WorkspaceValidationError);

    expect(repository.createForMember).not.toHaveBeenCalled();
  });

  it("hashes the accept token and normalizes the authenticated user's email", async () => {
    const token = "t".repeat(48);
    const result = await service.acceptInvitation({
      token,
      acceptedByUserId: "supabase-user-2",
      email: " Teammate@Example.com ",
    });

    expect(result).toEqual({ workspaceId: "workspace-1", workspaceName: "Acme", role: WorkspaceRole.Member });
    expect(repository.acceptParams).toMatchObject({
      acceptedByUserId: "supabase-user-2",
      normalizedEmail: "teammate@example.com",
    });
    expect(repository.acceptParams?.tokenHash).not.toBe(token);
    expect(repository.acceptParams?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects invalid or too-short invitation tokens", async () => {
    await expect(service.acceptInvitation({
      token: "short",
      acceptedByUserId: "user-1",
      email: "teammate@example.com",
    })).rejects.toBeInstanceOf(WorkspaceValidationError);
    expect(repository.accept).not.toHaveBeenCalled();
  });

  it("does not silently treat a non-pending invite as revocable", async () => {
    await service.createInvitation({
      workspaceId: "workspace-1",
      actorUserId: "owner-1",
      email: "teammate@example.com",
      role: WorkspaceRole.Member,
    });
    await service.revokeInvitation("workspace-1", "invitation-1", "owner-1");
    await expect(service.revokeInvitation("workspace-1", "invitation-1", "owner-1"))
      .rejects.toBeInstanceOf(WorkspaceInvitationConflictError);
  });
});
