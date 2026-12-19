import mongoose, { type ClientSession } from "mongoose";

import {
  WorkspaceAccessDeniedError,
  WorkspacePersistenceError,
  WorkspaceSlugConflictError,
} from "../domains/workspace/WorkspaceErrors.js";
import { WorkspaceMembershipStatus, WorkspaceRole, WorkspaceStatus } from "../domains/workspace/WorkspaceRoles.js";
import type { IWorkspaceRepository, CreateWorkspaceWithOwnerParams, UpdateWorkspaceForMemberParams } from "../domains/workspace/WorkspaceRepository.js";
import type { WorkspaceForUser, WorkspaceRecord } from "../domains/workspace/WorkspaceTypes.js";
import { WorkspaceMembershipModel } from "../models/WorkspaceMembership.model.js";
import { WorkspaceModel, type IWorkspace } from "../models/Workspace.model.js";

function toWorkspaceRecord(doc: IWorkspace): WorkspaceRecord {
  const details = doc.organizationDetails ?? {};
  return {
    id: String(doc._id),
    name: doc.name,
    slug: doc.slug,
    organizationDetails: {
      ...(typeof details.website === "string" ? { website: details.website } : {}),
      ...(typeof details.industry === "string" ? { industry: details.industry } : {}),
      ...(typeof details.companySize === "string" ? { companySize: details.companySize } : {}),
    },
    createdByUserId: doc.createdByUserId,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toWorkspaceForUser(
  workspace: IWorkspace,
  membership: {
    role: WorkspaceRole;
    status: WorkspaceMembershipStatus;
    joinedAt: Date;
  },
): WorkspaceForUser {
  return {
    workspace: toWorkspaceRecord(workspace),
    role: membership.role,
    membershipStatus: membership.status,
    joinedAt: membership.joinedAt,
  };
}

function isDuplicateSlugError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: number; keyPattern?: Record<string, unknown>; message?: string };
  return (
    candidate.code === 11000 &&
    (Boolean(candidate.keyPattern?.slug) || Boolean(candidate.message?.includes("uniq_workspace_slug")))
  );
}

function isTransactionUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: number; message?: string };
  return (
    candidate.code === 20 ||
    Boolean(candidate.message?.includes("Transaction numbers are only allowed on a replica set member or mongos"))
  );
}

async function endSessionSafely(session: ClientSession): Promise<void> {
  await session.endSession();
}

/**
 * MongoDB implementation of the workspace persistence port.
 *
 * Workspace + initial OWNER membership are committed in one transaction.
 * Workspace updates re-check membership and apply the update in one transaction
 * so a role revocation cannot race the authorization check.
 */
export class MongoWorkspaceRepository implements IWorkspaceRepository {
  async createWithOwner(params: CreateWorkspaceWithOwnerParams): Promise<WorkspaceRecord> {
    const session = await mongoose.startSession();
    try {
      const created = await session.withTransaction(async () => {
        const workspace = new WorkspaceModel({
          name: params.name,
          slug: params.slug,
          organizationDetails: params.organizationDetails,
          createdByUserId: params.createdByUserId,
          status: WorkspaceStatus.Active,
        });
        await workspace.save({ session });

        const ownerMembership = new WorkspaceMembershipModel({
          workspaceId: String(workspace._id),
          userId: params.createdByUserId,
          role: WorkspaceRole.Owner,
          status: WorkspaceMembershipStatus.Active,
        });
        await ownerMembership.save({ session });

        return toWorkspaceRecord(workspace);
      });

      if (!created) {
        throw new WorkspacePersistenceError("Workspace transaction completed without returning a workspace");
      }
      return created;
    } catch (error) {
      if (isDuplicateSlugError(error)) throw new WorkspaceSlugConflictError();
      if (isTransactionUnsupportedError(error)) {
        throw new WorkspacePersistenceError(
          "Workspace creation requires MongoDB transactions. Configure MongoDB as a replica set or sharded cluster.",
        );
      }
      throw error;
    } finally {
      await endSessionSafely(session);
    }
  }

  async findForMember(workspaceId: string, userId: string): Promise<WorkspaceForUser | null> {
    const membership = await WorkspaceMembershipModel.findOne({
      workspaceId,
      userId,
      status: WorkspaceMembershipStatus.Active,
    }).lean().exec();

    if (!membership) return null;

    const workspace = await WorkspaceModel.findOne({
      _id: workspaceId,
      status: WorkspaceStatus.Active,
    }).exec();

    if (!workspace) return null;

    return toWorkspaceForUser(workspace, {
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt,
    });
  }

  async listForUser(userId: string): Promise<WorkspaceForUser[]> {
    const memberships = await WorkspaceMembershipModel.find({
      userId,
      status: WorkspaceMembershipStatus.Active,
    }).sort({ joinedAt: -1 }).lean().exec();

    if (memberships.length === 0) return [];

    const workspaceIds = memberships.map((membership) => membership.workspaceId);
    const workspaces = await WorkspaceModel.find({
      _id: { $in: workspaceIds },
      status: WorkspaceStatus.Active,
    }).exec();

    const workspaceById = new Map(workspaces.map((workspace) => [String(workspace._id), workspace]));
    const result: WorkspaceForUser[] = [];

    for (const membership of memberships) {
      const workspace = workspaceById.get(membership.workspaceId);
      if (!workspace) continue;
      result.push(toWorkspaceForUser(workspace, {
        role: membership.role,
        status: membership.status,
        joinedAt: membership.joinedAt,
      }));
    }

    return result;
  }

  async isSlugAvailable(slug: string, excludingWorkspaceId?: string): Promise<boolean> {
    const query = excludingWorkspaceId
      ? { slug, _id: { $ne: excludingWorkspaceId } }
      : { slug };
    const existing = await WorkspaceModel.exists(query).exec();
    return existing === null;
  }

  async updateForMember(params: UpdateWorkspaceForMemberParams): Promise<WorkspaceRecord | null> {
    const session = await mongoose.startSession();
    try {
      const updated = await session.withTransaction(async () => {
        const workspace = await WorkspaceModel.findOne({
          _id: params.workspaceId,
          status: WorkspaceStatus.Active,
        }).session(session).exec();

        if (!workspace) return null;

        // Write the membership authorization version inside the transaction.
        // A concurrent membership removal/demotion must now contend on the same
        // document, preventing a stale authorization read from authorizing a write.
        const membership = await WorkspaceMembershipModel.findOneAndUpdate(
          {
            workspaceId: params.workspaceId,
            userId: params.actorUserId,
            status: WorkspaceMembershipStatus.Active,
            role: { $in: [...params.allowedRoles] },
          },
          { $inc: { authorizationVersion: 1 } },
          { returnDocument: "after", session },
        ).exec();

        if (!membership) throw new WorkspaceAccessDeniedError();

        const $set: Record<string, unknown> = {};
        const $unset: Record<string, 1> = {};

        if (params.patch.name !== undefined) $set.name = params.patch.name;
        if (params.patch.slug !== undefined) $set.slug = params.patch.slug;

        const details = params.patch.organizationDetails;
        if (details) {
          for (const key of ["website", "industry", "companySize"] as const) {
            const value = details[key];
            if (value === undefined) continue;
            const path = `organizationDetails.${key}`;
            if (value === null || value === "") $unset[path] = 1;
            else $set[path] = value;
          }
        }

        const update: Record<string, unknown> = {};
        if (Object.keys($set).length > 0) update.$set = $set;
        if (Object.keys($unset).length > 0) update.$unset = $unset;

        const saved = await WorkspaceModel.findOneAndUpdate(
          { _id: params.workspaceId, status: WorkspaceStatus.Active },
          update,
          { returnDocument: "after", runValidators: true, session },
        ).exec();

        return saved ? toWorkspaceRecord(saved) : null;
      });

      return updated ?? null;
    } catch (error) {
      if (isDuplicateSlugError(error)) throw new WorkspaceSlugConflictError();
      if (isTransactionUnsupportedError(error)) {
        throw new WorkspacePersistenceError(
          "Workspace updates require MongoDB transactions. Configure MongoDB as a replica set or sharded cluster.",
        );
      }
      throw error;
    } finally {
      await endSessionSafely(session);
    }
  }
}
