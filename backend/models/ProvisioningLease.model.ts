/**
 * Provisioning execution lease.
 *
 * Physically separate from the logical idempotency record (the workflow row).
 * The workflow row is permanent and identifies the operation; this row is
 * temporary, expires, and is released when a worker stops executing.
 *
 * `token` is a monotonically increasing fencing token per workflow. Workflow
 * state writes include the token they hold, so a worker whose lease expired
 * cannot overwrite state written by a newer worker.
 */

import mongoose, { Schema } from "mongoose";

export interface IProvisioningLeaseDoc {
  _id: string;
  owner: string;
  token: number;
  expiresAt: Date;
  acquiredAt: Date;
}

const ProvisioningLeaseSchema = new Schema<IProvisioningLeaseDoc>(
  {
    _id: { type: String, required: true },
    owner: { type: String, required: true },
    token: { type: Number, required: true },
    expiresAt: { type: Date, required: true },
    acquiredAt: { type: Date, required: true },
  },
  { _id: false, timestamps: false },
);

// No TTL index: documents are retained so fencing tokens stay monotonic.
ProvisioningLeaseSchema.index({ expiresAt: 1 });

export const ProvisioningLeaseModel = mongoose.model<IProvisioningLeaseDoc>(
  "ProvisioningLease",
  ProvisioningLeaseSchema,
);
