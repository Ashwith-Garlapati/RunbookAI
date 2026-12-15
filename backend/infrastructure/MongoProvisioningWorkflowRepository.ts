/**
 * MongoDB-backed Provisioning Workflow Repository.
 *
 * The workflow document is the PERMANENT logical idempotency record. It is
 * never deleted by retries. Execution leases live in a separate collection
 * (see MongoProvisioningLeaseStore); this document only stores the current
 * fencing token so state writes can be rejected if a newer worker took over.
 */

import mongoose, { Schema } from "mongoose";

import type {
  IProvisioningWorkflowRepository,
  ProvisioningWorkflowState,
} from "../domains/incident/IncidentProvisioningWorkflow.js";
import { WorkflowAlreadyExistsError, WorkflowVersionConflictError } from "../domains/incident/IncidentProvisioningWorkflow.js";

interface IWorkflowDoc {
  _id: string;
  teamId: string;
  operation?: string;
  status: string;
  stage?: string;
  params: Record<string, unknown>;
  fingerprint?: string;
  requiresChannel?: boolean;
  incidentId?: string;
  channelId?: string;
  channelName?: string;
  investigationId?: string;
  error?: string;
  failedStage?: string;
  attempts?: number;
  leaseToken?: number;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

const WorkflowSchema = new Schema<IWorkflowDoc>(
  {
    _id: { type: String, required: true },
    teamId: { type: String, required: true },
    operation: { type: String, default: "incident.provision" },
    status: { type: String, required: true },
    stage: { type: String, default: "DECLARE" },
    params: { type: Schema.Types.Mixed, required: true },
    fingerprint: { type: String, default: "" },
    requiresChannel: { type: Boolean, default: false },
    incidentId: { type: String },
    channelId: { type: String },
    channelName: { type: String },
    investigationId: { type: String },
    error: { type: String },
    failedStage: { type: String },
    attempts: { type: Number, default: 0 },
    leaseToken: { type: Number },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    version: { type: Number, required: true, default: 1 },
  },
  { _id: false, timestamps: false },
);

WorkflowSchema.index({ teamId: 1, status: 1 });
WorkflowSchema.index(
  { incidentId: 1 },
  { partialFilterExpression: { incidentId: { $type: "string" } }, name: "idx_workflow_incident_v2" },
);
// Logical identity: one permanent record per (team, operation, idempotency key).
WorkflowSchema.index(
  { teamId: 1, operation: 1, "params.idempotencyKey": 1 },
  {
    unique: true,
    // `$type: "string"` excludes missing AND null keys, so legacy rows that
    // stored null do not collide with each other during index creation.
    partialFilterExpression: { "params.idempotencyKey": { $type: "string" } },
    name: "idx_workflow_logical_identity",
  },
);
// Backward-compatible index for rows written before `operation` existed.
WorkflowSchema.index(
  { "params.idempotencyKey": 1, teamId: 1 },
  {
    unique: true,
    partialFilterExpression: { "params.idempotencyKey": { $type: "string" } },
    name: "idx_workflow_idempotency_v2",
  },
);

export const WorkflowModel = mongoose.model<IWorkflowDoc>("ProvisioningWorkflow", WorkflowSchema);

function toState(doc: IWorkflowDoc): ProvisioningWorkflowState {
  return {
    id: doc._id,
    teamId: doc.teamId,
    operation: doc.operation ?? "incident.provision",
    status: doc.status as ProvisioningWorkflowState["status"],
    stage: (doc.stage as ProvisioningWorkflowState["stage"] | undefined) ?? "DECLARE",
    params: doc.params as unknown as ProvisioningWorkflowState["params"],
    fingerprint: doc.fingerprint ?? "",
    requiresChannel: doc.requiresChannel ?? false,
    incidentId: doc.incidentId ?? undefined,
    channelId: doc.channelId ?? undefined,
    channelName: doc.channelName ?? undefined,
    investigationId: doc.investigationId ?? undefined,
    error: doc.error ?? undefined,
    failedStage: (doc.failedStage as ProvisioningWorkflowState["failedStage"] | undefined) ?? undefined,
    attempts: doc.attempts ?? 0,
    leaseToken: doc.leaseToken ?? undefined,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    version: doc.version,
  };
}

function toDoc(state: ProvisioningWorkflowState): Record<string, unknown> {
  return {
    _id: state.id,
    teamId: state.teamId,
    operation: state.operation,
    status: state.status,
    stage: state.stage,
    params: state.params,
    fingerprint: state.fingerprint,
    requiresChannel: state.requiresChannel,
    ...(state.incidentId !== undefined ? { incidentId: state.incidentId } : {}),
    ...(state.channelId !== undefined ? { channelId: state.channelId } : {}),
    ...(state.channelName !== undefined ? { channelName: state.channelName } : {}),
    ...(state.investigationId !== undefined ? { investigationId: state.investigationId } : {}),
    ...(state.error !== undefined ? { error: state.error } : {}),
    ...(state.failedStage !== undefined ? { failedStage: state.failedStage } : {}),
    attempts: state.attempts,
    ...(state.leaseToken !== undefined ? { leaseToken: state.leaseToken } : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    version: state.version,
  };
}

/**
 * `_id` is immutable; never include it in `$set`. Fields that were cleared
 * (notably `error` / `failedStage` after a successful retry) must be `$unset`
 * because a missing key in `$set` does not remove a previously written value.
 */
function toUpdateStatement(state: ProvisioningWorkflowState): {
  $set: Record<string, unknown>;
  $unset?: Record<string, "">;
} {
  const { _id: _ignored, ...set } = toDoc(state);
  const unset: Record<string, ""> = {};
  if (state.error === undefined) unset.error = "";
  if (state.failedStage === undefined) unset.failedStage = "";
  return Object.keys(unset).length > 0 ? { $set: set, $unset: unset } : { $set: set };
}

export class MongoProvisioningWorkflowRepository implements IProvisioningWorkflowRepository {
  async create(state: ProvisioningWorkflowState): Promise<ProvisioningWorkflowState> {
    try {
      const doc = new WorkflowModel(toDoc(state));
      await doc.save();
      return state;
    } catch (error: unknown) {
      if (isDuplicateKeyError(error)) throw new WorkflowAlreadyExistsError(state.id);
      throw error;
    }
  }

  async update(
    state: ProvisioningWorkflowState,
    expected?: { leaseToken?: number },
  ): Promise<ProvisioningWorkflowState> {
    const filter: Record<string, unknown> = {
      _id: state.id,
      version: state.version - 1,
    };
    if (expected?.leaseToken !== undefined) filter.leaseToken = expected.leaseToken;

    const doc = await WorkflowModel.findOneAndUpdate(
      filter,
      toUpdateStatement(state),
      { returnDocument: "after" },
    );
    if (!doc) {
      const current = await WorkflowModel.findById(state.id).select("version leaseToken").lean();
      throw new WorkflowVersionConflictError(
        state.id,
        `Version/lease conflict: expected version ${state.version}` +
          (current?.version ? `, current is ${current.version}` : "") +
          (expected?.leaseToken !== undefined ? `, lease token ${expected.leaseToken}` : ""),
      );
    }
    return state;
  }

  async findById(id: string): Promise<ProvisioningWorkflowState | null> {
    const doc = await WorkflowModel.findById(id);
    return doc ? toState(doc) : null;
  }

  async findByIdempotencyKey(teamId: string, key: string): Promise<ProvisioningWorkflowState | null> {
    const doc = await WorkflowModel.findOne({ teamId, "params.idempotencyKey": key }).sort({ createdAt: -1 });
    return doc ? toState(doc) : null;
  }

  async bindLease(id: string, token: number): Promise<boolean> {
    const result = await WorkflowModel.updateOne(
      {
        _id: id,
        $or: [
          { leaseToken: { $exists: false } },
          { leaseToken: null },
          { leaseToken: { $lt: token } },
          { leaseToken: token },
        ],
      },
      { $set: { leaseToken: token } },
    );
    return result.modifiedCount > 0 || result.matchedCount > 0;
  }

  async clearLease(id: string, token: number): Promise<void> {
    await WorkflowModel.updateOne({ _id: id, leaseToken: token }, { $set: { leaseToken: null } });
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  const withCode = error as { code?: number | string; message?: string };
  return withCode?.code === 11000 || /duplicate key|E11000/i.test(withCode?.message ?? "");
}
