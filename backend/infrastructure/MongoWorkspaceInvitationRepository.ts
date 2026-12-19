import mongoose, { type ClientSession } from "mongoose";

import {
  WorkspaceAccessDeniedError,
  WorkspaceInvitationConflictError,
  WorkspaceInvitationNotFoundError,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
} from "../domains/workspace/WorkspaceErrors.js";
import type {
  AcceptWorkspaceInvitationParams,
  CreateWorkspaceInvitationParams,
  IWorkspaceInvitationRepository,
  WorkspaceInvitationRecord,
} from "../domains/workspace/WorkspaceInvitationRepository.js";
import {
  WorkspaceInvitationStatus,
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceStatus,
} from "../domains/workspace/WorkspaceRoles.js";
import { WorkspaceInvitationModel, type IWorkspaceInvitation } from "../models/WorkspaceInvitation.model.js";
import { WorkspaceMembershipModel } from "../models/WorkspaceMembership.model.js";
import { WorkspaceModel } from "../models/Workspace.model.js";

function toInvitationRecord(doc: IWorkspaceInvitation): WorkspaceInvitationRecord {
  return {
    id: String(doc._id),
    workspaceId: doc.workspaceId,
    email: doc.email,
    role: doc.role,
    invitedByUserId: doc.invitedByUserId,
    status: doc.status,
    expiresAt: doc.expiresAt,
    ...(doc.acceptedAt ? { acceptedAt: doc.acceptedAt } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: number }).code === 11000);
}

function isTransactionUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: number; message?: string };
  return candidate.code === 20 || Boolean(candidate.message?.includes(
    "Transaction numbers are only allowed on a replica set member or mongos",
  ));
}

async function requireManager(
  workspaceId: string,
  actorUserId: string,
  session: ClientSession,
): Promise<void> {
  const membership = await WorkspaceMembershipModel.findOneAndUpdate(
    {
      workspaceId,
      userId: actorUserId,
      status: WorkspaceMembershipStatus.Active,
      role: { $in: [WorkspaceRole.Owner, WorkspaceRole.Admin] },
    },
    { $inc: { authorizationVersion: 1 } },
    { returnDocument: "after", session },
  ).exec();

  if (!membership) throw new WorkspaceAccessDeniedError("Only workspace Owners and Admins can manage invitations");
}

export class MongoWorkspaceInvitationRepository implements IWorkspaceInvitationRepository {
  async createForMember(params: CreateWorkspaceInvitationParams): Promise<WorkspaceInvitationRecord> {
    const session = await mongoose.startSession();
    try {
      const created = await session.withTransaction(async () => {
        const workspace = await WorkspaceModel.findOne({
          _id: params.workspaceId,
          status: WorkspaceStatus.Active,
        }).session(session).exec();
        if (!workspace) throw new WorkspaceNotFoundError();

        await requireManager(params.workspaceId, params.actorUserId, session);
        const now = new Date();
        await WorkspaceInvitationModel.updateMany(
          {
            workspaceId: params.workspaceId,
            normalizedEmail: params.normalizedEmail,
            status: WorkspaceInvitationStatus.Pending,
            expiresAt: { $lte: now },
          },
          { $set: { status: WorkspaceInvitationStatus.Expired } },
          { session },
        ).exec();

        const invitation = new WorkspaceInvitationModel({
          workspaceId: params.workspaceId,
          email: params.email,
          normalizedEmail: params.normalizedEmail,
          role: params.role,
          invitedByUserId: params.actorUserId,
          tokenHash: params.tokenHash,
          status: WorkspaceInvitationStatus.Pending,
          expiresAt: params.expiresAt,
        });
        await invitation.save({ session });
        return toInvitationRecord(invitation);
      });

      if (!created) throw new WorkspacePersistenceError("Invitation transaction completed without returning an invitation");
      return created;
    } catch (error) {
      if (isDuplicateKey(error)) throw new WorkspaceInvitationConflictError();
      if (isTransactionUnsupported(error)) {
        throw new WorkspacePersistenceError("Invitation management requires MongoDB transactions. Configure MongoDB as a replica set or sharded cluster.");
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  async listForMember(workspaceId: string, actorUserId: string): Promise<WorkspaceInvitationRecord[]> {
    const workspace = await WorkspaceModel.findOne({
      _id: workspaceId,
      status: WorkspaceStatus.Active,
    }).lean().exec();
    if (!workspace) throw new WorkspaceNotFoundError();

    const membership = await WorkspaceMembershipModel.findOne({
      workspaceId,
      userId: actorUserId,
      status: WorkspaceMembershipStatus.Active,
      role: { $in: [WorkspaceRole.Owner, WorkspaceRole.Admin] },
    }).lean().exec();
    if (!membership) throw new WorkspaceAccessDeniedError("Only workspace Owners and Admins can manage invitations");

    const now = new Date();
    await WorkspaceInvitationModel.updateMany(
      {
        workspaceId,
        status: WorkspaceInvitationStatus.Pending,
        expiresAt: { $lte: now },
      },
      { $set: { status: WorkspaceInvitationStatus.Expired } },
    ).exec();

    const invitations = await WorkspaceInvitationModel.find({ workspaceId })
      .sort({ createdAt: -1 })
      .exec();
    return invitations.map(toInvitationRecord);
  }

  async revokeForMember(
    workspaceId: string,
    invitationId: string,
    actorUserId: string,
  ): Promise<WorkspaceInvitationRecord | null> {
    const session = await mongoose.startSession();
    try {
      const revoked = await session.withTransaction(async () => {
        const workspace = await WorkspaceModel.findOne({
          _id: workspaceId,
          status: WorkspaceStatus.Active,
        }).session(session).exec();
        if (!workspace) throw new WorkspaceNotFoundError();

        await requireManager(workspaceId, actorUserId, session);
        const invitation = await WorkspaceInvitationModel.findOneAndUpdate(
          {
            _id: invitationId,
            workspaceId,
            status: WorkspaceInvitationStatus.Pending,
            expiresAt: { $gt: new Date() },
          },
          {
            $set: {
              status: WorkspaceInvitationStatus.Revoked,
              revokedAt: new Date(),
              revokedByUserId: actorUserId,
            },
          },
          { returnDocument: "after", session },
        ).exec();
        return invitation ? toInvitationRecord(invitation) : null;
      });
      return revoked ?? null;
    } catch (error) {
      if (isTransactionUnsupported(error)) {
        throw new WorkspacePersistenceError("Invitation management requires MongoDB transactions. Configure MongoDB as a replica set or sharded cluster.");
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  async accept(params: AcceptWorkspaceInvitationParams): Promise<{
    workspaceId: string;
    workspaceName: string;
    role: import("../models/WorkspaceInvitation.model.js").WorkspaceInvitationRole;
  }> {
    const session = await mongoose.startSession();
    try {
      const accepted = await session.withTransaction(async () => {
        const invitation = await WorkspaceInvitationModel.findOne({
          tokenHash: params.tokenHash,
          status: WorkspaceInvitationStatus.Pending,
          expiresAt: { $gt: new Date() },
        }).select("+tokenHash").session(session).exec();

        if (!invitation) throw new WorkspaceInvitationNotFoundError();
        if (invitation.normalizedEmail !== params.normalizedEmail) {
          throw new WorkspaceAccessDeniedError("Sign in with the email address this invitation was sent to");
        }

        const workspace = await WorkspaceModel.findOne({
          _id: invitation.workspaceId,
          status: WorkspaceStatus.Active,
        }).session(session).exec();
        if (!workspace) throw new WorkspaceInvitationNotFoundError();

        const existingMembership = await WorkspaceMembershipModel.findOne({
          workspaceId: invitation.workspaceId,
          userId: params.acceptedByUserId,
        }).session(session).exec();

        if (existingMembership?.status === WorkspaceMembershipStatus.Active) {
          throw new WorkspaceInvitationConflictError("You already belong to this workspace");
        }

        if (existingMembership) {
          existingMembership.role = invitation.role;
          existingMembership.status = WorkspaceMembershipStatus.Active;
          existingMembership.joinedAt = new Date();
          existingMembership.invitedByUserId = invitation.invitedByUserId;
          await existingMembership.save({ session });
        } else {
          const membership = new WorkspaceMembershipModel({
            workspaceId: invitation.workspaceId,
            userId: params.acceptedByUserId,
            role: invitation.role,
            status: WorkspaceMembershipStatus.Active,
            invitedByUserId: invitation.invitedByUserId,
          });
          await membership.save({ session });
        }

        const consumed = await WorkspaceInvitationModel.findOneAndUpdate(
          {
            _id: invitation._id,
            status: WorkspaceInvitationStatus.Pending,
            expiresAt: { $gt: new Date() },
          },
          {
            $set: {
              status: WorkspaceInvitationStatus.Accepted,
              acceptedAt: new Date(),
              acceptedByUserId: params.acceptedByUserId,
            },
          },
          { returnDocument: "after", session },
        ).exec();

        if (!consumed) throw new WorkspaceInvitationNotFoundError();

        return {
          workspaceId: invitation.workspaceId,
          workspaceName: workspace.name,
          role: invitation.role,
        };
      });
      if (!accepted) throw new WorkspaceInvitationNotFoundError();
      return accepted;
    } catch (error) {
      if (isDuplicateKey(error)) throw new WorkspaceInvitationConflictError("You already have a membership in this workspace");
      if (isTransactionUnsupported(error)) {
        throw new WorkspacePersistenceError("Invitation acceptance requires MongoDB transactions. Configure MongoDB as a replica set or sharded cluster.");
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }
}
