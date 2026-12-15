/**
 * External Incident Identity Mapping - Dedicated collection for cross-system correlation.
 *
 * Maps (teamId, provider, providerAccountId, externalIncidentId) → internalIncidentId
 * Enforces uniqueness at the database level with a composite unique index.
 *
 * This is separate from the Incident document to enable:
 * - True database-level uniqueness enforcement (no two incidents can claim the same external identity)
 * - Atomic upsert operations for idempotent linking
 * - Efficient lookup by external identity without scanning incident documents
 * - Clean migration path if schema evolves
 */

import mongoose, { Schema } from "mongoose";

const ExternalIncidentIdentitySchema = new Schema(
  {
    _id: { type: String, required: true },
    teamId: { type: String, required: true },
    provider: { type: String, required: true },
    providerAccountId: { type: String, required: true },
    externalIncidentId: { type: String, required: true },
    internalIncidentId: { type: String, required: true },
    linkedAt: { type: Date, required: true, default: Date.now },
    updatedAt: { type: Date, required: true, default: Date.now },
    // Optional provider-specific metadata (e.g., webhook URLs, integration config)
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false, timestamps: false },
);

/**
 * Unique composite index enforcing: one external identity per (teamId, provider, providerAccountId, externalIncidentId)
 * This is the core uniqueness guarantee - prevents silent reassignment of external identities.
 */
ExternalIncidentIdentitySchema.index(
  { teamId: 1, provider: 1, providerAccountId: 1, externalIncidentId: 1 },
  { unique: true, name: "idx_external_identity_unique" },
);

/**
 * Lookup index for finding all external identities for a given internal incident.
 * Useful for audit/reconciliation and when unlinking.
 */
ExternalIncidentIdentitySchema.index(
  { teamId: 1, internalIncidentId: 1 },
  { name: "idx_external_identity_by_incident" },
);

export interface IExternalIncidentIdentityDoc {
  _id: string;
  teamId: string;
  provider: string;
  providerAccountId: string;
  externalIncidentId: string;
  internalIncidentId: string;
  linkedAt: Date;
  updatedAt: Date;
  metadata: Record<string, unknown>;
}

export const ExternalIncidentIdentityModel = mongoose.model<IExternalIncidentIdentityDoc>(
  "ExternalIncidentIdentity",
  ExternalIncidentIdentitySchema,
);