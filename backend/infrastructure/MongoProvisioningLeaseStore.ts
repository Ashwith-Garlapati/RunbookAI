/**
 * MongoDB-backed execution lease store.
 *
 * Acquisition is a single atomic findOneAndUpdate over an expired/missing
 * lease, with a compare-and-set insert fallback for the first acquisition.
 * Tokens increase monotonically so fencing survives lease expiry/release.
 */

import { ProvisioningLeaseModel } from "../models/ProvisioningLease.model.js";
import type {
  IProvisioningLeaseStore,
  ProvisioningLease,
} from "../domains/incident/IncidentProvisioningWorkflow.js";

export class MongoProvisioningLeaseStore implements IProvisioningLeaseStore {
  async acquire(workflowId: string, owner: string, ttlMs: number): Promise<ProvisioningLease | null> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    const taken = await ProvisioningLeaseModel.findOneAndUpdate(
      {
        _id: workflowId,
        $or: [{ expiresAt: { $lte: now } }, { expiresAt: { $exists: false } }],
      },
      {
        $inc: { token: 1 },
        $set: { owner, expiresAt, acquiredAt: now },
      },
      { returnDocument: "after" },
    );

    if (taken) {
      return { token: taken.token, owner: taken.owner, expiresAt: taken.expiresAt };
    }

    try {
      const created = await ProvisioningLeaseModel.create({
        _id: workflowId,
        owner,
        token: 1,
        expiresAt,
        acquiredAt: now,
      });
      return { token: created.token, owner: created.owner, expiresAt: created.expiresAt };
    } catch (error: unknown) {
      // Another worker created/took the lease between our update and insert.
      if (isDuplicateKeyError(error)) return null;
      throw error;
    }
  }

  async renew(workflowId: string, token: number, ttlMs: number): Promise<boolean> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const updated = await ProvisioningLeaseModel.findOneAndUpdate(
      { _id: workflowId, token, expiresAt: { $gt: now } },
      { $set: { expiresAt } },
      { returnDocument: "after" },
    ).lean();
    return updated !== null;
  }

  async release(workflowId: string, token: number): Promise<void> {
    // Keep the document so the fencing token never reuses a value.
    await ProvisioningLeaseModel.updateOne(
      { _id: workflowId, token },
      { $set: { expiresAt: new Date(0) } },
    );
  }

  async get(workflowId: string): Promise<ProvisioningLease | null> {
    const doc = await ProvisioningLeaseModel.findById(workflowId).lean();
    if (!doc) return null;
    return { token: doc.token, owner: doc.owner, expiresAt: doc.expiresAt };
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  const withCode = error as { code?: number | string; message?: string };
  return withCode?.code === 11000 || /duplicate key|E11000/i.test(withCode?.message ?? "");
}
