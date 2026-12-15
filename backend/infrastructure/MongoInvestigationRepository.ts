import { InvestigationModel, type IInvestigationDoc, type IPendingDomainEventDoc } from "../models/Investigation.model.js";
import type { IInvestigationRepository, PendingInvestigationParams } from "../domains/investigation/InvestigationRepository.js";
import type { InvestigationId } from "../domains/investigation/types.js";
import type { IDomainEvent } from "../domains/investigation/interfaces.js";
import type { InvestigationStatus } from "../domains/investigation/InvestigationStatus.js";
import { Investigation, type InvestigationProps } from "../domains/investigation/Investigation.js";
import { InvestigationStatus as Status, InvestigationConcurrencyError, IdempotencyConflictError } from "../domains/investigation/InvestigationStatus.js";
import type { Trigger } from "../domains/investigation/Trigger.js";
import type { TriggerSource } from "../domains/investigation/TriggerSource.js";
import type { TriggerType } from "../domains/investigation/TriggerType.js";

function toDocument(investigation: Investigation): Record<string, unknown> {
  return {
    _id: investigation.id,
    organizationId: investigation.organizationId,
    title: investigation.title,
    description: investigation.description,
    severity: investigation.severity,
    status: investigation.status,
    trigger: {
      id: investigation.trigger.id,
      source: investigation.trigger.source,
      type: investigation.trigger.type,
      actor: investigation.trigger.actor,
      payload: investigation.trigger.payload,
      timestamp: investigation.trigger.timestamp,
      metadata: investigation.trigger.metadata,
    },
    createdBy: investigation.createdBy,
    createdAt: investigation.createdAt,
    updatedAt: investigation.updatedAt,
    startedAt: investigation.startedAt,
    completedAt: investigation.completedAt,
    resolvedBy: investigation.resolvedBy,
    resolvedAt: investigation.resolvedAt,
    reopenedBy: investigation.reopenedBy,
    reopenedAt: investigation.reopenedAt,
    affectedServices: investigation.affectedServices,
    tags: investigation.tags,
    evidenceIds: investigation.evidenceIds,
    findingIds: investigation.findingIds,
    runbookId: investigation.runbookId,
    reportId: investigation.reportId,
    timelineEventIds: investigation.timelineEventIds,
    metadata: investigation.metadata,
    incidentId: investigation.incidentId,
    version: investigation.version,
  };
}

/**
 * Converts an aggregate's uncommitted domain events into durable pending-event
 * documents. Called by create()/update() so the events are written in the SAME
 * write as the aggregate state - never in a follow-up call that a crash could
 * skip.
 */
function toPendingEventDocs(investigation: Investigation): IPendingDomainEventDoc[] {
  return investigation.peekEvents().map((event) => {
    const parts = String(event.eventId).split(":");
    const parsedIndex = parts.length >= 3 ? Number(parts[parts.length - 1]) : NaN;
    return {
      eventId: event.eventId,
      eventType: event.eventType,
      investigationId: event.investigationId,
      version: event.version,
      index: typeof event.index === "number" ? event.index : Number.isInteger(parsedIndex) ? parsedIndex : 0,
      payload: (event.payload ?? {}) as Record<string, unknown>,
      occurredAt: event.occurredAt,
      enqueuedAt: new Date(),
      attempts: 0,
    };
  });
}

/**
 * Converts a durable pending-event document back into a domain event for the
 * relay to republish. The event id/version/index are preserved exactly, so
 * TimelineHandler derives the same idempotent timeline identity as the fast path.
 */
export function pendingEventToDomain(event: IPendingDomainEventDoc): IDomainEvent {
  return {
    eventId: event.eventId as IDomainEvent["eventId"],
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    investigationId: event.investigationId as InvestigationId,
    version: event.version,
    index: event.index,
    payload: event.payload,
  };
}

export interface PendingInvestigationEvent {
  readonly investigationId: InvestigationId;
  readonly event: IPendingDomainEventDoc;
}

export interface ClaimPendingEventsResult {
  readonly claimed: PendingInvestigationEvent[];
  readonly investigationIds: InvestigationId[];
}

/**
 * The exact filter used to claim relay work. Exported so the EXPLAIN test can
 * verify the production query uses idx_investigation_pending_relay_v1.
 */
export function buildPendingRelayClaimFilter(now: Date, graceMs: number): Record<string, unknown> {
  const eligibleBefore = new Date(now.getTime() - Math.max(0, graceMs));
  return {
    "pendingEvents.0.eventId": { $exists: true },
    $or: [
      { relayLockedUntil: { $exists: false } },
      { relayLockedUntil: null },
      { relayLockedUntil: { $lte: now } },
    ],
    pendingEvents: {
      $elemMatch: {
        $or: [
          { enqueuedAt: { $lte: eligibleBefore } },
          { enqueuedAt: { $exists: false } },
        ],
      },
    },
  };
}

/** Converts Mongo document to domain props without pendingEvents (they're handled separately). */
function toDomainProps(doc: IInvestigationDoc): Omit<InvestigationProps, "pendingEvents" | "deadLetteredEvents" | "relayLockedUntil"> & { version: number } {
  const trigger: Trigger = {
    id: doc.trigger.id,
    source: doc.trigger.source as TriggerSource,
    type: doc.trigger.type as TriggerType,
    actor: doc.trigger.actor,
    payload: doc.trigger.payload,
    timestamp: doc.trigger.timestamp,
    metadata: doc.trigger.metadata,
  };

  return {
    id: doc._id as InvestigationId,
    organizationId: doc.organizationId as InvestigationProps["organizationId"],
    title: doc.title,
    description: doc.description,
    severity: doc.severity,
    status: doc.status as InvestigationStatus,
    trigger,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    startedAt: doc.startedAt,
    completedAt: doc.completedAt,
    resolvedBy: doc.resolvedBy as InvestigationProps["resolvedBy"],
    resolvedAt: doc.resolvedAt as InvestigationProps["resolvedAt"],
    reopenedBy: doc.reopenedBy as InvestigationProps["reopenedBy"],
    reopenedAt: doc.reopenedAt as InvestigationProps["reopenedAt"],
    affectedServices: doc.affectedServices,
    tags: doc.tags,
    evidenceIds: doc.evidenceIds as InvestigationProps["evidenceIds"],
    findingIds: doc.findingIds as InvestigationProps["findingIds"],
    runbookId: doc.runbookId as InvestigationProps["runbookId"],
    reportId: doc.reportId as InvestigationProps["reportId"],
    timelineEventIds: doc.timelineEventIds as InvestigationProps["timelineEventIds"],
    metadata: doc.metadata,
    ...((doc.incidentId ?? (doc.metadata as Record<string, unknown> | undefined)?.incidentId)
      ? { incidentId: String(doc.incidentId ?? (doc.metadata as Record<string, unknown>).incidentId) }
      : {}),
    version: typeof doc.version === "number" ? doc.version : 0,
  };
}

function toDomain(doc: IInvestigationDoc): Investigation {
  return Investigation.reconstitute(toDomainProps(doc));
}

export class MongoInvestigationRepository implements IInvestigationRepository {
  async create(investigation: Investigation): Promise<Investigation> {
    const doc = new InvestigationModel({
      ...toDocument(investigation),
      pendingEvents: toPendingEventDocs(investigation),
    });
    await doc.save();
    // Events stay in the aggregate buffer for the service's best-effort fast
    // path; they are already durable in pendingEvents.
    return investigation;
  }

  async createOrFindByConversation(
    investigation: Investigation,
    identity: {
      conversationKey: string;
      teamId: string;
      channelId: string;
      threadTs?: string;
      rootMessageTs?: string;
    },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    if (!identity.conversationKey) {
      throw new Error("conversationKey is required for atomic conversation creation");
    }

    const exactConversationFilter = {
      "metadata.teamId": identity.teamId,
      "metadata.channelId": identity.channelId,
      ...(identity.threadTs
        ? { "metadata.threadTs": identity.threadTs }
        : identity.rootMessageTs
          ? { "metadata.rootMessageTs": identity.rootMessageTs }
          : {}),
    };

    // Read first only to reuse legacy documents that predate conversationKey.
    // New concurrent writes remain protected by the unique key below.
    const legacyOrExisting = await InvestigationModel.findOne(exactConversationFilter)
      .sort({ createdAt: -1 });
    if (legacyOrExisting) {
      const currentKey = String(legacyOrExisting.get("metadata.conversationKey") ?? "");
      if (!currentKey) {
        await InvestigationModel.updateOne(
          { _id: legacyOrExisting._id, "metadata.conversationKey": { $exists: false } },
          { $set: { "metadata.conversationKey": identity.conversationKey } },
        );
        const refreshed = await InvestigationModel.findById(legacyOrExisting._id);
        return { investigation: toDomain(refreshed ?? legacyOrExisting), created: false };
      }
      return { investigation: toDomain(legacyOrExisting), created: false };
    }

    try {
      const doc = new InvestigationModel({
        ...toDocument(investigation),
        pendingEvents: toPendingEventDocs(investigation),
      });
      await doc.save();
      return { investigation, created: true };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;

      // A second process may have won the conversation-key race. If the
      // collision was instead on _id or another unique constraint, preserve
      // the original error rather than misclassifying it as a replay.
      const winner = await InvestigationModel.findOne({
        "metadata.conversationKey": identity.conversationKey,
      });
      if (winner) return { investigation: toDomain(winner), created: false };

      const legacyWinner = await InvestigationModel.findOne(exactConversationFilter)
        .sort({ createdAt: -1 });
      if (legacyWinner) return { investigation: toDomain(legacyWinner), created: false };
      throw error;
    }
  }

  /**
   * Atomic primary-investigation create-or-find. The unique partial index on
   * (metadata.teamId, incidentId) is the cross-process arbiter; this method
   * creates no timeline side effects for losing contenders.
   */
  async createOrFindByIncident(
    investigation: Investigation,
    identity: { teamId: string; incidentId: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    if (!identity.teamId || !identity.incidentId) {
      throw new Error("teamId and incidentId are required for primary investigation creation");
    }

    const filter = { "metadata.teamId": identity.teamId, incidentId: identity.incidentId };
    const existing = await InvestigationModel.findOne(filter);
    if (existing) return { investigation: toDomain(existing), created: false };

    // Heal the legacy metadata-only relationship before creating a new primary
    // row. The new top-level field is what the unique index enforces.
    const legacy = await InvestigationModel.findOne({
      "metadata.teamId": identity.teamId,
      "metadata.incidentId": identity.incidentId,
      incidentId: { $exists: false },
    }).sort({ createdAt: 1 });
    if (legacy) {
      try {
        await InvestigationModel.updateOne(
          { _id: legacy._id, incidentId: { $exists: false } },
          { $set: { incidentId: identity.incidentId } },
        );
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        const winner = await InvestigationModel.findOne(filter);
        if (winner) return { investigation: toDomain(winner), created: false };
        throw error;
      }
      const healed = await InvestigationModel.findById(legacy._id);
      return { investigation: toDomain(healed ?? legacy), created: false };
    }

    try {
      const doc = new InvestigationModel({
        ...toDocument(investigation),
        pendingEvents: toPendingEventDocs(investigation),
      });
      await doc.save();
      return { investigation, created: true };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;

      const winner = await InvestigationModel.findOne(filter);
      if (winner) return { investigation: toDomain(winner), created: false };
      // A duplicate on _id or a different unique index is not a replay.
      throw error;
    }
  }

  async update(investigation: Investigation): Promise<Investigation> {
    const expectedVersion = investigation.version;

    // The filter version is the version AS LOADED. On success the persisted
    // version advances by exactly one. The legacy `$exists: false` branch is a
    // one-time bootstrap for documents that predate versioning, so it is only
    // eligible when the caller loaded version 0 - otherwise a stale aggregate
    // could silently overwrite a versioned document.
    const versionPredicate =
      expectedVersion === 0
        ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
        : { version: expectedVersion };

    const doc = await InvestigationModel.findOneAndUpdate(
      { _id: investigation.id, ...versionPredicate },
      {
        $set: {
          ...toDocument(investigation),
          version: expectedVersion + 1,
        },
        // Atomically push new events into the durable pending queue.
        // Even if the app crashes after this write but before InvestigationService
        // can publish, the leased relay will redeliver from this field.
        $push: {
          pendingEvents: { $each: toPendingEventDocs(investigation) },
        },
      },
      { returnDocument: "after", upsert: false },
    );

    if (!doc) {
      // Re-read current version for the error
      const current = await InvestigationModel.findById(investigation.id).select("version").lean();
      const currentVersion = current && typeof (current as { version?: unknown }).version === "number"
        ? (current as { version: number }).version
        : 0;
      throw new InvestigationConcurrencyError(expectedVersion, currentVersion);
    }

    // Increment local version to match persisted state. The uncommitted event
    // buffer is left intact for the service's best-effort fast-path publish.
    investigation._setVersion(expectedVersion + 1);
    return investigation;
  }

  async findById(id: InvestigationId): Promise<Investigation | null> {
    const doc = await InvestigationModel.findById(id);
    return doc ? toDomain(doc) : null;
  }

  async findByStatus(status: InvestigationStatus): Promise<Investigation[]> {
    const docs = await InvestigationModel.find({ status });
    return docs.map(toDomain);
  }

  async findActive(): Promise<Investigation[]> {
    const terminalStatuses = [Status.Completed, Status.Archived];
    const docs = await InvestigationModel.find({
      status: { $nin: terminalStatuses },
    });
    return docs.map(toDomain);
  }

  async findCompleted(): Promise<Investigation[]> {
    const docs = await InvestigationModel.find({ status: Status.Completed });
    return docs.map(toDomain);
  }

  async findBySlackChannel(channelId: string): Promise<Investigation[]> {
    // Query the canonical channelId field in metadata (set by associateConversation/TriggerDispatcher).
    // Also check slackChannelId for backward compatibility with legacy data.
    const docs = await InvestigationModel.find({
      $or: [
        { "metadata.channelId": channelId },
        { "metadata.slackChannelId": channelId },
      ],
    }).sort({ createdAt: -1 });
    return docs.map(toDomain);
  }

  async findReusableBySlackThread(
    teamId: string,
    channelId: string,
    threadTs: string,
  ): Promise<Investigation[]> {
    // Uses canonical metadata fields (teamId, channelId, threadTs)
    // Primary investigations have these set via InvestigationService.createOrAssociateInvestigation
    const docs = await InvestigationModel.find({
      "metadata.teamId": teamId,
      "metadata.channelId": channelId,
      "metadata.threadTs": threadTs,
      status: { $nin: REUSABLE_EXCLUDED_STATUSES },
    }).sort({ createdAt: -1 });
    return docs.map(toDomain);
  }

  async findReusableBySlackChannel(teamId: string, channelId: string): Promise<Investigation[]> {
    // Uses canonical metadata fields (teamId, channelId)
    // Primary investigations have these set via InvestigationService
    const docs = await InvestigationModel.find({
      "metadata.teamId": teamId,
      "metadata.channelId": channelId,
      status: { $nin: REUSABLE_EXCLUDED_STATUSES },
    }).sort({ createdAt: -1 });
    return docs.map(toDomain);
  }

  async findReusableByMessageTs(
    teamId: string,
    channelId: string,
    messageTs: string,
  ): Promise<Investigation[]> {
    // Uses rootMessageTs for main-channel message idempotence.
    // Each root message is its own conversation, identified by (teamId, channelId, rootMessageTs).
    const docs = await InvestigationModel.find({
      "metadata.teamId": teamId,
      "metadata.channelId": channelId,
      "metadata.rootMessageTs": messageTs,
      status: { $nin: REUSABLE_EXCLUDED_STATUSES },
    }).sort({ createdAt: -1 });
    return docs.map(toDomain);
  }

  async findByReusableSlackUser(params: {
    teamId: string;
    createdBy: string;
    createdAfter: Date;
  }): Promise<Investigation[]> {
    const docs = await InvestigationModel.find({
      "metadata.teamId": params.teamId,
      createdBy: params.createdBy,
      createdAt: { $gte: params.createdAfter },
      status: { $nin: REUSABLE_EXCLUDED_STATUSES },
    }).sort({ createdAt: -1 });
    return docs.map(toDomain);
  }

  async findByIncidentId(teamId: string, incidentId: string): Promise<Investigation | null> {
    const doc = await InvestigationModel.findOne({
      "metadata.teamId": teamId,
      $or: [{ incidentId }, { "metadata.incidentId": incidentId }],
    }).sort({ createdAt: 1 });
    return doc ? toDomain(doc) : null;
  }

  async findByIdempotencyKey(teamId: string, idempotencyKey: string): Promise<Investigation | null> {
    const doc = await InvestigationModel.findOne({
      "metadata.teamId": teamId,
      "metadata.idempotencyKey": idempotencyKey,
    });
    return doc ? toDomain(doc) : null;
  }

  async createOrFindByIdempotencyKey(
    teamId: string,
    idempotencyKey: string,
    fingerprint: string,
    params: PendingInvestigationParams,
  ): Promise<{ investigation: Investigation; created: boolean }> {
    if (!teamId) {
      throw new Error("teamId is required for tenant-scoped idempotency");
    }
    if (!idempotencyKey) {
      throw new Error("idempotencyKey is required for idempotent creation");
    }

    // Persist first; the tenant-scoped unique index
    // (metadata.teamId, metadata.idempotencyKey) is the cross-process arbiter.
    // No read-before-write: a losing contender must never surface a raw E11000.
    const investigation = Investigation.create({
      ...params,
      metadata: {
        ...(params.metadata ?? {}),
        teamId,
        idempotencyKey,
        requestFingerprint: fingerprint,
      },
      idempotencyKey,
      requestFingerprint: fingerprint,
    });

    try {
      await this.create(investigation);
      return { investigation, created: true };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;

      const winner = await this.findByIdempotencyKey(teamId, idempotencyKey);
      if (!winner) throw error;

      const winnerFingerprint = String(winner.metadata.requestFingerprint ?? "");
      if (winnerFingerprint !== fingerprint) {
        throw new IdempotencyConflictError(teamId, idempotencyKey, winner.id);
      }
      return { investigation: winner, created: false };
    }
  }

  async delete(id: InvestigationId): Promise<void> {
    await InvestigationModel.findByIdAndDelete(id);
  }

  async removePendingEvents(investigationId: InvestigationId, eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) return;
    await InvestigationModel.updateOne(
      { _id: investigationId },
      { $pull: { pendingEvents: { eventId: { $in: [...eventIds] } } } },
    );
  }

  /**
   * Atomically claims up to `limit` documents with pending events older than
   * `graceMs` and not leased by another relay. The lease is a document-level
   * concurrency guard; per-event age is re-checked after the claim.
   */
  async claimPendingEvents(
    limit: number,
    leaseMs: number,
    graceMs = 0,
    now: Date = new Date(),
  ): Promise<ClaimPendingEventsResult> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const eligibleBefore = new Date(now.getTime() - Math.max(0, graceMs));
    const claimed: PendingInvestigationEvent[] = [];
    const investigationIds: InvestigationId[] = [];

    for (let i = 0; i < limit; i++) {
      const doc = await InvestigationModel.findOneAndUpdate(
        buildPendingRelayClaimFilter(now, graceMs),
        { $set: { relayLockedUntil: leaseUntil } },
        { sort: { relayLockedUntil: 1, updatedAt: 1 }, returnDocument: "after" },
      ).lean();

      if (!doc) break;
      investigationIds.push(String(doc._id) as InvestigationId);

      for (const event of doc.pendingEvents ?? []) {
        const enqueuedAt = event.enqueuedAt instanceof Date
          ? event.enqueuedAt.getTime()
          : new Date(String(event.enqueuedAt)).getTime();
        if (Number.isFinite(enqueuedAt) && enqueuedAt > eligibleBefore.getTime()) {
          continue; // fresh event: the fast path still owns the grace window
        }
        claimed.push({ investigationId: String(doc._id) as InvestigationId, event });
      }
    }

    return { claimed, investigationIds };
  }

  async recordPendingEventFailure(
    investigationId: InvestigationId,
    eventId: string,
    error: string,
  ): Promise<void> {
    await InvestigationModel.updateOne(
      { _id: investigationId, "pendingEvents.eventId": eventId },
      {
        $inc: { "pendingEvents.$.attempts": 1 },
        $set: {
          "pendingEvents.$.lastAttemptAt": new Date(),
          "pendingEvents.$.lastError": error.slice(0, 1000),
        },
      },
    );
  }

  async deadLetterPendingEvent(
    investigationId: InvestigationId,
    eventId: string,
    error: string,
  ): Promise<void> {
    const doc = await InvestigationModel.findOne(
      { _id: investigationId, "pendingEvents.eventId": eventId },
    ).lean();
    const event = (doc?.pendingEvents ?? []).find((candidate) => candidate.eventId === eventId);
    if (!event) return;

    const dead: IPendingDomainEventDoc = {
      ...event,
      attempts: (event.attempts ?? 0) + 1,
      lastAttemptAt: new Date(),
      lastError: error.slice(0, 1000),
    };
    await InvestigationModel.updateOne(
      { _id: investigationId, "pendingEvents.eventId": eventId },
      {
        $pull: { pendingEvents: { eventId } },
        $push: { deadLetteredEvents: dead },
      },
    );
  }

  /** Releases document leases at the end of a relay tick. */
  async releaseRelayClaim(investigationIds: readonly InvestigationId[]): Promise<void> {
    if (investigationIds.length === 0) return;
    await InvestigationModel.updateMany(
      { _id: { $in: [...investigationIds] } },
      { $unset: { relayLockedUntil: 1 } },
    );
  }

  /**
   * Read-only visibility into events that exhausted their retry budget.
   * Dead-lettered events are never silently dropped; operators can inspect
   * (and manually replay) them from this listing.
   */
  async findDeadLetteredEvents(
    investigationId: InvestigationId,
  ): Promise<IPendingDomainEventDoc[]> {
    const doc = await InvestigationModel.findById(investigationId).lean();
    return [...(doc?.deadLetteredEvents ?? [])];
  }
}

const REUSABLE_EXCLUDED_STATUSES = [Status.Resolved, Status.Completed, Status.Archived];

function isDuplicateKeyError(error: unknown): boolean {
  const candidate = error as { code?: number | string; message?: string };
  return candidate?.code === 11000 || /E11000|duplicate key/i.test(candidate?.message ?? "");
}
