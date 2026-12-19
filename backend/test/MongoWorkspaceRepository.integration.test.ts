/**
 * MongoDB integration coverage for workspace persistence and authorization.
 *
 * These tests require a local MongoDB replica set because workspace creation
 * and updates use MongoDB transactions. Set MONGODB_TEST_URI to run them;
 * they are skipped when it is absent. vitest.setup.ts restricts this URI to
 * localhost/127.0.0.1, and this suite uses and drops only a uniquely named test DB.
 */

import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  WorkspaceAccessDeniedError,
  WorkspaceSlugConflictError,
} from "../domains/workspace/WorkspaceErrors.js";
import {
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceStatus,
} from "../domains/workspace/WorkspaceRoles.js";
import { MongoWorkspaceRepository } from "../infrastructure/MongoWorkspaceRepository.js";
import { WorkspaceMembershipModel } from "../models/WorkspaceMembership.model.js";
import { WorkspaceModel } from "../models/Workspace.model.js";

const uri = process.env.MONGODB_TEST_URI;

describe.skipIf(!uri)("Mongo workspace repository integration", () => {
  const repository = new MongoWorkspaceRepository();
  const dbName = `runbookai_workspace_test_${process.pid}_${Date.now()}`;

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName });
    // Wait for the real MongoDB indexes before testing uniqueness guarantees.
    await Promise.all([WorkspaceModel.init(), WorkspaceMembershipModel.init()]);
  });

  beforeEach(async () => {
    await WorkspaceMembershipModel.deleteMany({});
    await WorkspaceModel.deleteMany({});
  });

  afterAll(async () => {
    try {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.connection.dropDatabase().catch(() => undefined);
      }
    } finally {
      await mongoose.disconnect();
    }
  });

  async function createWorkspace(slug = "acme", ownerUserId = "owner-1") {
    return repository.createWithOwner({
      name: "Acme Engineering",
      slug,
      organizationDetails: { industry: "Software" },
      createdByUserId: ownerUserId,
    });
  }

  it("persists the workspace and its initial active Owner membership", async () => {
    const workspace = await createWorkspace();

    const persistedWorkspace = await WorkspaceModel.findById(workspace.id).lean().exec();
    const ownerMembership = await WorkspaceMembershipModel.findOne({
      workspaceId: workspace.id,
      userId: "owner-1",
    }).lean().exec();

    expect(persistedWorkspace).not.toBeNull();
    expect(persistedWorkspace?.name).toBe("Acme Engineering");
    expect(persistedWorkspace?.organizationDetails?.industry).toBe("Software");
    expect(ownerMembership).toMatchObject({
      workspaceId: workspace.id,
      userId: "owner-1",
      role: WorkspaceRole.Owner,
      status: WorkspaceMembershipStatus.Active,
    });
  });

  it("enforces unique slugs, unique workspace memberships, and one active Owner", async () => {
    const workspace = await createWorkspace();

    const indexes = await WorkspaceMembershipModel.collection.indexes();
    const ownerIndex = indexes.find((index) => index.name === "uniq_active_workspace_owner");
    const membershipIndex = indexes.find((index) => index.name === "uniq_workspace_membership");

    expect(ownerIndex?.unique).toBe(true);
    expect(ownerIndex?.partialFilterExpression).toMatchObject({
      role: WorkspaceRole.Owner,
      status: WorkspaceMembershipStatus.Active,
    });
    expect(membershipIndex?.unique).toBe(true);

    await expect(createWorkspace("acme", "owner-2")).rejects.toBeInstanceOf(
      WorkspaceSlugConflictError,
    );
    await expect(
      WorkspaceMembershipModel.create({
        workspaceId: workspace.id,
        userId: "owner-2",
        role: WorkspaceRole.Owner,
        status: WorkspaceMembershipStatus.Active,
      }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      WorkspaceMembershipModel.create({
        workspaceId: workspace.id,
        userId: "owner-1",
        role: WorkspaceRole.Member,
        status: WorkspaceMembershipStatus.Active,
      }),
    ).rejects.toMatchObject({ code: 11000 });

    // The failed duplicate-slug transaction must not leave an extra workspace
    // or an orphaned membership behind.
    expect(await WorkspaceModel.countDocuments({}).exec()).toBe(1);
    expect(await WorkspaceMembershipModel.countDocuments({}).exec()).toBe(1);
  });

  it("finds only active members and lists only active workspaces", async () => {
    const active = await createWorkspace("active-workspace", "shared-user");
    const removed = await createWorkspace("removed-workspace", "shared-user");
    const archived = await createWorkspace("archived-workspace", "shared-user");

    await WorkspaceMembershipModel.updateOne(
      { workspaceId: removed.id, userId: "shared-user" },
      { $set: { status: WorkspaceMembershipStatus.Removed } },
    ).exec();
    await WorkspaceModel.updateOne(
      { _id: archived.id },
      { $set: { status: WorkspaceStatus.Archived } },
    ).exec();

    const found = await repository.findForMember(active.id, "shared-user");
    expect(found?.workspace.id).toBe(active.id);
    expect(await repository.findForMember(removed.id, "shared-user")).toBeNull();
    expect(await repository.findForMember(archived.id, "shared-user")).toBeNull();

    const listed = await repository.listForUser("shared-user");
    expect(listed.map((entry) => entry.workspace.id)).toEqual([active.id]);
  });

  it("updates workspace details only for an allowed active role and increments authorizationVersion", async () => {
    const workspace = await createWorkspace();
    await WorkspaceMembershipModel.create({
      workspaceId: workspace.id,
      userId: "admin-1",
      role: WorkspaceRole.Admin,
      status: WorkspaceMembershipStatus.Active,
    });

    const updated = await repository.updateForMember({
      workspaceId: workspace.id,
      actorUserId: "admin-1",
      allowedRoles: [WorkspaceRole.Owner, WorkspaceRole.Admin],
      patch: { name: "Acme Platform", organizationDetails: { industry: "Infrastructure" } },
    });

    expect(updated?.name).toBe("Acme Platform");
    expect(updated?.organizationDetails.industry).toBe("Infrastructure");

    const adminMembership = await WorkspaceMembershipModel.findOne({
      workspaceId: workspace.id,
      userId: "admin-1",
    }).lean().exec();
    expect(adminMembership?.authorizationVersion).toBe(1);
  });

  it("rejects updates from members, suspended memberships, and removed memberships", async () => {
    const workspace = await createWorkspace();
    await WorkspaceMembershipModel.create({
      workspaceId: workspace.id,
      userId: "member-1",
      role: WorkspaceRole.Member,
      status: WorkspaceMembershipStatus.Active,
    });

    const update = (actorUserId: string) =>
      repository.updateForMember({
        workspaceId: workspace.id,
        actorUserId,
        allowedRoles: [WorkspaceRole.Owner, WorkspaceRole.Admin],
        patch: { name: "Unauthorized update" },
      });

    await expect(update("member-1")).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);

    await WorkspaceMembershipModel.updateOne(
      { workspaceId: workspace.id, userId: "member-1" },
      { $set: { role: WorkspaceRole.Admin, status: WorkspaceMembershipStatus.Suspended } },
    ).exec();
    await expect(update("member-1")).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);

    await WorkspaceMembershipModel.updateOne(
      { workspaceId: workspace.id, userId: "member-1" },
      { $set: { status: WorkspaceMembershipStatus.Removed } },
    ).exec();
    await expect(update("member-1")).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);

    const unchanged = await WorkspaceModel.findById(workspace.id).lean().exec();
    expect(unchanged?.name).toBe("Acme Engineering");
  });

  it("clears organization detail fields and returns null for a missing workspace", async () => {
    const workspace = await createWorkspace();

    const updated = await repository.updateForMember({
      workspaceId: workspace.id,
      actorUserId: "owner-1",
      allowedRoles: [WorkspaceRole.Owner],
      patch: { organizationDetails: { industry: null } },
    });

    expect(updated?.organizationDetails.industry).toBeUndefined();
    expect(
      await repository.updateForMember({
        workspaceId: "missing-workspace",
        actorUserId: "owner-1",
        allowedRoles: [WorkspaceRole.Owner],
        patch: { name: "Does not exist" },
      }),
    ).toBeNull();
  });

  it("checks slug availability while excluding the current workspace", async () => {
    const workspace = await createWorkspace();

    await expect(repository.isSlugAvailable("acme")).resolves.toBe(false);
    await expect(repository.isSlugAvailable("acme", workspace.id)).resolves.toBe(true);
    await expect(repository.isSlugAvailable("another-workspace")).resolves.toBe(true);
  });
});
