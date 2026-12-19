import { describe, expect, it } from "vitest";

import {
  WorkspaceInvitationStatus,
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceStatus,
} from "../domains/workspace/WorkspaceRoles.js";
import { WorkspaceInvitationModel } from "../models/WorkspaceInvitation.model.js";
import { WorkspaceMembershipModel } from "../models/WorkspaceMembership.model.js";
import { WorkspaceModel } from "../models/Workspace.model.js";

describe("workspace persistence models", () => {
  it("validates a workspace and normalizes its slug", async () => {
    const workspace = new WorkspaceModel({
      name: "  Acme Engineering  ",
      slug: "Acme-Engineering",
      createdByUserId: "supabase-user-uuid",
    });

    await expect(workspace.validate()).resolves.toBeUndefined();
    expect(workspace.name).toBe("Acme Engineering");
    expect(workspace.slug).toBe("acme-engineering");
    expect(workspace.status).toBe(WorkspaceStatus.Active);
    expect(workspace._id).toBeTruthy();
  });

  it("rejects a workspace slug containing spaces", async () => {
    const workspace = new WorkspaceModel({
      name: "Acme Engineering",
      slug: "acme engineering",
      createdByUserId: "supabase-user-uuid",
    });

    await expect(workspace.validate()).rejects.toThrow();
  });

  it("rejects a membership role that is not a workspace role", async () => {
    const membership = new WorkspaceMembershipModel({
      workspaceId: "workspace-1",
      userId: "supabase-user-uuid",
      role: "incident_commander",
    });

    await expect(membership.validate()).rejects.toThrow();
  });

  it("defaults a new membership to active", async () => {
    const membership = new WorkspaceMembershipModel({
      workspaceId: "workspace-1",
      userId: "supabase-user-uuid",
      role: WorkspaceRole.Member,
    });

    await expect(membership.validate()).resolves.toBeUndefined();
    expect(membership.status).toBe(WorkspaceMembershipStatus.Active);
  });

  it("does not allow inviting someone directly as Owner", async () => {
    const invitation = new WorkspaceInvitationModel({
      workspaceId: "workspace-1",
      email: "person@example.com",
      normalizedEmail: "person@example.com",
      role: WorkspaceRole.Owner,
      invitedByUserId: "owner-user-uuid",
      tokenHash: "hashed-one-time-token",
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(invitation.validate()).rejects.toThrow();
  });

  it("defaults invitations to pending", async () => {
    const invitation = new WorkspaceInvitationModel({
      workspaceId: "workspace-1",
      email: "person@example.com",
      normalizedEmail: "person@example.com",
      role: WorkspaceRole.Admin,
      invitedByUserId: "owner-user-uuid",
      tokenHash: "hashed-one-time-token",
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(invitation.validate()).resolves.toBeUndefined();
    expect(invitation.status).toBe(WorkspaceInvitationStatus.Pending);
  });

  it("defines database indexes for workspace, membership, and invitation uniqueness", () => {
    const workspaceIndexes = WorkspaceModel.schema.indexes();
    const membershipIndexes = WorkspaceMembershipModel.schema.indexes();
    const invitationIndexes = WorkspaceInvitationModel.schema.indexes();

    expect(workspaceIndexes.some(([keys, options]) =>
      "slug" in keys && options.unique === true
    )).toBe(true);

    expect(membershipIndexes.some(([keys, options]) =>
      "userId" in keys && "workspaceId" in keys && options.unique === true
    )).toBe(true);

    expect(membershipIndexes.some(([, options]) =>
      options.name === "uniq_active_workspace_owner" &&
      options.unique === true &&
      options.partialFilterExpression !== undefined
    )).toBe(true);

    expect(invitationIndexes.some(([, options]) =>
      options.name === "uniq_pending_workspace_invitation_email" &&
      options.unique === true &&
      options.partialFilterExpression !== undefined
    )).toBe(true);
  });
});
