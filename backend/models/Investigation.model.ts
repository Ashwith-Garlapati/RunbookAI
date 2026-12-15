import mongoose, { Schema } from "mongoose";

/** Individual pending event document (stored in array within Investigation). */
export interface IPendingDomainEventDoc {
  eventId: string;
  eventType: string;
  investigationId: string;
  version: number;
  /** Position in the unsaved event batch that this event belongs to. */
  index: number;
  payload: Record<string, unknown>;
  occurredAt: Date;
  enqueuedAt: Date;
  attempts?: number;
  lastAttemptAt?: Date;
  lastError?: string;
  relayLockedUntil?: Date;
}

export interface IInvestigationDoc {
  _id: string;
  organizationId?: string;
  title: string;
  description: string;
  severity: string;
  status: string;
  trigger: {
    id: string;
    source: string;
    type: string;
    actor: string;
    payload: Record<string, unknown>;
    timestamp: Date;
    metadata: Record<string, unknown>;
  };
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  resolvedBy?: string;
  resolvedAt?: Date;
  reopenedBy?: string;
  reopenedAt?: Date;
  affectedServices: string[];
  tags: string[];
  evidenceIds: string[];
  findingIds: string[];
  runbookId?: string;
  reportId?: string;
  timelineEventIds: string[];
  metadata: Record<string, unknown>;
  /** Explicit link to the incident this investigation belongs to (for primary investigations). */
  incidentId?: string;
  /** Optimistic concurrency control version. Legacy documents may not have this field. */
  version?: number;
  /** Events written atomically with the aggregate update, awaiting durable delivery. */
  pendingEvents?: IPendingDomainEventDoc[];
  /** Events that exceeded max retry attempts; kept for operator visibility. */
  deadLetteredEvents?: IPendingDomainEventDoc[];
  /** Short lease used by the relay to claim a document for publishing. */
  relayLockedUntil?: Date;
}

const PendingEventSchema = new Schema<IPendingDomainEventDoc>(
  {
    eventId: { type: String, required: true },
    eventType: { type: String, required: true },
    investigationId: { type: String, required: true },
    version: { type: Number, required: true },
    index: { type: Number, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    occurredAt: { type: Date, required: true },
    enqueuedAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    lastAttemptAt: { type: Date },
    lastError: { type: String },
    relayLockedUntil: { type: Date },
  },
  { _id: false },
);

const InvestigationSchema = new Schema<IInvestigationDoc>(
  {
    _id: { type: String, required: true },
    organizationId: { type: String },
    title: { type: String, required: true },
    description: { type: String, required: true },
    severity: { type: String, required: true },
    status: { type: String, required: true },
    trigger: {
      id: { type: String, required: true },
      source: { type: String, required: true },
      type: { type: String, required: true },
      actor: { type: String, required: true },
      payload: { type: Schema.Types.Mixed, default: {} },
      timestamp: { type: Date, required: true },
      metadata: { type: Schema.Types.Mixed, default: {} },
    },
    createdBy: { type: String, required: true },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    startedAt: { type: Date },
    completedAt: { type: Date },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
    reopenedBy: { type: String },
    reopenedAt: { type: Date },
    affectedServices: { type: [String], default: [] },
    tags: { type: [String], default: [] },
    evidenceIds: { type: [String], default: [] },
    findingIds: { type: [String], default: [] },
    runbookId: { type: String },
    reportId: { type: String },
    timelineEventIds: { type: [String], default: [] },
    metadata: { type: Schema.Types.Mixed, default: {} },
    /** Explicit link to the incident this investigation belongs to (for primary investigations). */
    incidentId: { type: String },
    /** Optimistic concurrency control version. Incremented on every mutation. */
    version: { type: Number, default: 0 },
    /** Events written atomically with the aggregate update, awaiting durable delivery. */
    pendingEvents: { type: [PendingEventSchema], default: undefined },
    /** Events that exceeded max retry attempts; kept for operator visibility. */
    deadLetteredEvents: { type: [PendingEventSchema], default: undefined },
    /** Short lease used by the relay to claim a document for publishing. */
    relayLockedUntil: { type: Date },
  },
  { _id: false, timestamps: false }
);

InvestigationSchema.index({ status: 1 });
InvestigationSchema.index({ createdAt: -1 });
InvestigationSchema.index({ organizationId: 1 });
InvestigationSchema.index({ "metadata.teamId": 1, "metadata.channelId": 1 });
InvestigationSchema.index({ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1 });
InvestigationSchema.index({ "metadata.slackChannelId": 1 });
/**
 * Durable conversation identity. A unique key prevents concurrent Slack
 * events/mentions from creating duplicate investigations for the same exact
 * conversation. The key is only populated for conversation-associated
 * investigations; primary incident investigations do not participate.
 */
InvestigationSchema.index(
  { "metadata.conversationKey": 1 },
  {
    unique: true,
    partialFilterExpression: { "metadata.conversationKey": { $gt: "" } },
    name: "idx_investigation_conversation_identity_v1",
  },
);
/** Unique index for primary investigation: one per (teamId, incidentId). Partial filter allows non-primary investigations (incidentId not set). */
InvestigationSchema.index(
  { "metadata.teamId": 1, incidentId: 1 },
  {
    unique: true,
    partialFilterExpression: { incidentId: { $gt: "" } },
    name: "idx_investigation_primary_incident_v2",
  },
);
/**
 * Unique index for main-channel conversation idempotence.
 * Each (teamId, channelId, rootMessageTs) tuple maps to exactly one investigation.
 * Partial filter ensures only documents with non-empty rootMessageTs are indexed.
 * This enables atomic find-or-create for concurrent requests without race conditions.
 */
InvestigationSchema.index(
  { "metadata.teamId": 1, "metadata.channelId": 1, "metadata.rootMessageTs": 1 },
  // `$gt: ""` is supported in partialFilterExpression and excludes missing,
  // null, and empty values (the previous `$nin` filter is not supported).
  {
    unique: true,
    partialFilterExpression: { "metadata.rootMessageTs": { $gt: "" } },
    name: "idx_investigation_thread_v2",
  },
);
/**
 * Unique tenant-scoped index for idempotency key protection.
 * Same idempotency key can exist across teams, but duplicates within
 * a team are prevented. The partial filter ensures the index only
 * applies to documents where the key is set.
 */
InvestigationSchema.index(
  { "metadata.teamId": 1, "metadata.idempotencyKey": 1 },
  {
    unique: true,
    partialFilterExpression: { "metadata.idempotencyKey": { $gt: "" } },
    name: "idx_investigation_idempotency_v1",
  },
);
/**
 * Relay sweep for pending investigation events. Sparse partial index: only
 * documents with a non-empty pendingEvents array are indexed, so the sweep
 * never scans clean investigations. relayLockedUntil orders claimable docs.
 */
InvestigationSchema.index(
  { relayLockedUntil: 1, "pendingEvents.0.eventId": 1 },
  {
    partialFilterExpression: { "pendingEvents.0.eventId": { $exists: true } },
    name: "idx_investigation_pending_relay_v1",
  },
);

export const InvestigationModel = mongoose.model<IInvestigationDoc>(
  "Investigation",
  InvestigationSchema
);