/**
 * Investigation Domain - Investigation Repository Interface
 *
 * Defines the persistence contract for Investigation aggregates.
 * Implementations must handle serialization/deserialization without
 * leaking infrastructure details into the domain layer.
 *
 * The repository works with aggregate root instances, not raw data.
 * No MongoDB, SQL, or any other storage technology should be referenced here.
 */

import type { InvestigationId } from "./types.js";
import type { InvestigationStatus } from "./InvestigationStatus.js";
import type { Investigation, CreateInvestigationParams } from "./Investigation.js";

export interface IInvestigationRepository {
  /** Persists a new investigation. */
  create(investigation: Investigation): Promise<Investigation>;

  /**
   * Atomically creates an investigation for a Slack conversation, or returns
   * the existing investigation when another request already claimed the
   * same conversation identity. Implementations must enforce this with a
   * durable uniqueness primitive (a unique index in MongoDB).
   */
  createOrFindByConversation(
    investigation: Investigation,
    identity: {
      conversationKey: string;
      teamId: string;
      channelId: string;
      threadTs?: string;
      rootMessageTs?: string;
    },
  ): Promise<{ investigation: Investigation; created: boolean }>;

  /**
   * Atomically creates a primary investigation for an incident, or returns
   * the existing primary investigation for the same (teamId, incidentId).
   * Implementations must enforce this at the persistence boundary.
   */
  createOrFindByIncident(
    investigation: Investigation,
    identity: { teamId: string; incidentId: string },
  ): Promise<{ investigation: Investigation; created: boolean }>;

  /** Updates an existing investigation. */
  update(investigation: Investigation): Promise<Investigation>;

  /** Retrieves an investigation by its ID, or null if not found. */
  findById(id: InvestigationId): Promise<Investigation | null>;

  /** Retrieves all investigations with the given status. */
  findByStatus(status: InvestigationStatus): Promise<Investigation[]>;

  /** Retrieves all active investigations (not completed or archived). */
  findActive(): Promise<Investigation[]>;

  /**
   * Retrieves all investigations triggered from the given Slack channel,
   * most recent first. Used to link @RunbookAI mentions to existing
   * investigations in the same conversation.
   */
  findBySlackChannel(channelId: string): Promise<Investigation[]>;

  /**
   * Retrieves REUSABLE investigations (not Resolved / Completed / Archived)
   * associated with an exact Slack thread (teamId + channelId + threadTs),
   * most recent first. threadTs is "" for non-thread messages.
   */
  findReusableBySlackThread(
    teamId: string,
    channelId: string,
    threadTs: string,
  ): Promise<Investigation[]>;

  /**
   * Retrieves REUSABLE investigations associated with a Slack channel
   * (teamId + channelId), regardless of thread, most recent first.
   */
  findReusableBySlackChannel(teamId: string, channelId: string): Promise<Investigation[]>;

  /**
   * Retrieves REUSABLE investigations associated with an exact Slack message
   * (teamId + channelId + messageTs), for main-channel message idempotence.
   * Used when threadTs is empty - each root message is its own conversation.
   */
  findReusableByMessageTs(
    teamId: string,
    channelId: string,
    messageTs: string,
  ): Promise<Investigation[]>;

  /**
   * Retrieves REUSABLE investigations created by the same user within the
   * given team after a cut-off time, most recent first. Used for the
   * "same user within 30 minutes" association fallback.
   */
  findByReusableSlackUser(params: {
    teamId: string;
    createdBy: string;
    createdAfter: Date;
  }): Promise<Investigation[]>;

  /** Retrieves all completed investigations. */
  findCompleted(): Promise<Investigation[]>;

  /**
   * Retrieves the primary investigation for a given incident.
   * Returns null if no primary investigation is linked to this incident.
   * Used by the Incident Provisioning Workflow and evidence ingestion.
   */
  findByIncidentId(teamId: string, incidentId: string): Promise<Investigation | null>;

  /**
   * Retrieves an investigation by idempotency key (tenant-scoped).
   * Used to prevent duplicate investigation creation on retry.
   */
  findByIdempotencyKey(teamId: string, idempotencyKey: string): Promise<Investigation | null>;

  /**
   * Atomically removes delivered events from the pending queue. Called by the
   * InvestigationService after a successful fast-path publish, or by the relay
   * fallback after a successful republish. Failed deliveries stay pending.
   */
  removePendingEvents(investigationId: InvestigationId, eventIds: readonly string[]): Promise<void>;

  /**
   * Atomically creates an investigation identified by its idempotency key,
   * or returns the existing one if the same key already exists for the same team.
   * Throws IdempotencyConflictError if the same key exists with a different fingerprint.
   * The fingerprint is an opaque string derived from request parameters to detect
   * conflicting requests (same key, different payload).
   */
  createOrFindByIdempotencyKey(
    teamId: string,
    idempotencyKey: string,
    fingerprint: string,
    params: PendingInvestigationParams,
  ): Promise<{ investigation: Investigation; created: boolean }>;

  /** Permanently removes an investigation. */
  delete(id: InvestigationId): Promise<void>;
}

/** Parameters for a pending investigation to be created with idempotency key protection. */
export type PendingInvestigationParams = CreateInvestigationParams;