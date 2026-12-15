/**
 * Investigation Domain - Timeline Service
 *
 * Manages the chronological record of events for each investigation.
 * Listens to domain events from the Investigation aggregate and records
 * corresponding timeline entries.
 *
 * Uses an in-memory Map as a write-through cache. If a repository is
 * provided, events are also persisted to MongoDB.
 */

import type { InvestigationId, TimelineEventId } from "./types.js";
import type { IDomainEvent } from "./interfaces.js";
import type { TimelineEventType } from "./TimelineEventType.js";
import { TimelineEvent } from "./TimelineEvent.js";

export interface ITimelineRepository {
  create(event: TimelineEvent): Promise<void>;
  findByInvestigationId(investigationId: InvestigationId): Promise<TimelineEvent[]>;
}

export class TimelineService {
  private readonly _events: Map<InvestigationId, TimelineEvent[]> = new Map();
  private readonly _repository: ITimelineRepository | undefined;

  constructor(repository?: ITimelineRepository) {
    this._repository = repository;
  }

  /**
   * Records an event with a stable per-investigation identity. This is used
   * for lifecycle facts such as "investigation created" where concurrent
   * retries and crash recovery must converge on the same timeline row.
   * The deterministic event ID is protected by MongoDB's `_id` uniqueness.
   */
  async recordIdempotent(
    params: {
      investigationId: InvestigationId;
      type: TimelineEventType;
      description: string;
      metadata?: Record<string, unknown>;
    },
    identity: string,
  ): Promise<TimelineEvent> {
    const normalizedIdentity = identity.trim();
    if (!normalizedIdentity) throw new Error("Timeline idempotency identity is required");

    const eventId = `${params.investigationId}:${normalizedIdentity}` as TimelineEventId;
    const cached = (this._events.get(params.investigationId) ?? []).find((event) => event.id === eventId);
    if (cached) return cached;

    const event = TimelineEvent.create({ ...params, id: eventId });
    if (this._repository) {
      try {
        await this._repository.create(event);
      } catch (error) {
        // A concurrent writer may have inserted the same deterministic event
        // first. Only treat the error as a replay when that exact row exists.
        let persisted: TimelineEvent[];
        try {
          persisted = await this._repository.findByInvestigationId(params.investigationId);
        } catch {
          throw error;
        }
        const winner = persisted.find((candidate) => candidate.id === eventId);
        if (!winner) throw error;
        this.cacheEvent(winner);
        return winner;
      }
    }

    this.cacheEvent(event);
    return event;
  }

  /**
   * Records a new timeline entry for an investigation.
   * Returns the created TimelineEvent for reference attachment.
   */
  record(params: {
    investigationId: InvestigationId;
    type: TimelineEventType;
    description: string;
    metadata?: Record<string, unknown>;
  }): TimelineEvent {
    const event = TimelineEvent.create(params);
    this.cacheEvent(event);

    if (this._repository) {
      this._repository.create(event).catch((err) => {
        console.error("[TimelineService] Failed to persist timeline event:", err);
      });
    }

    return event;
  }

  /**
   * Records a timeline entry derived from a domain event.
   * Convenience method for the InvestigationService to bridge domain events
   * to the timeline. Accepts an optional payload for metadata.
   */
  recordFromDomainEvent(
    domainEvent: IDomainEvent & { readonly payload?: Record<string, unknown> },
    type: TimelineEventType,
    description: string,
  ): TimelineEvent {
    const eventPayload = domainEvent.payload;
    return this.record({
      investigationId: domainEvent.investigationId,
      type,
      description,
      ...(eventPayload !== undefined ? { metadata: eventPayload } : {}),
    });
  }

  /**
   * Returns the full chronological timeline for an investigation.
   * Falls back to cached in-memory events only; use hydrate() to load
   * persisted events after a restart.
   */
  getTimeline(investigationId: InvestigationId): readonly TimelineEvent[] {
    return this._events.get(investigationId) ?? [];
  }

  private cacheEvent(event: TimelineEvent): void {
    const events = this._events.get(event.investigationId) ?? [];
    if (!events.some((existing) => existing.id === event.id)) {
      events.push(event);
      events.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    }
    this._events.set(event.investigationId, events);
  }

  /**
   * Loads persisted timeline events from the repository into the cache.
   * Merges by event ID (no duplicates) and sorts chronologically.
   * Call after a restart before reading a timeline.
   */
  async hydrate(investigationId: InvestigationId): Promise<readonly TimelineEvent[]> {
    if (!this._repository) {
      return this.getTimeline(investigationId);
    }
    const persisted = await this._repository.findByInvestigationId(investigationId);
    for (const event of persisted) this.cacheEvent(event);
    return this._events.get(investigationId) ?? [];
  }

  /**
   * Returns just the IDs of timeline events for an investigation.
   * Used to sync with the Investigation aggregate's timelineEventIds.
   */
  getTimelineIds(investigationId: InvestigationId): string[] {
    return this.getTimeline(investigationId).map((e) => e.id);
  }

  /**
   * Checks whether a timeline exists for the given investigation.
   */
  hasTimeline(investigationId: InvestigationId): boolean {
    return this._events.has(investigationId);
  }
}
