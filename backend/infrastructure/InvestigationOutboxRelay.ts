/**
 * InvestigationOutboxRelay - leased relay for durable pending event delivery.
 *
 * Pending events are written into the Investigation document in the SAME
 * atomic update as the aggregate state (see MongoInvestigationRepository).
 * This relay repairs the write-then-publish window: if the process crashes or
 * a fast-path subscriber fails after the write, the event is still in
 * pendingEvents and is republished here.
 *
 * Guarantees:
 * - at-least-once delivery (duplicate delivery is made idempotent by handlers)
 * - a document is leased via relayLockedUntil so two relay instances do not
 *   process it concurrently
 * - a grace window (graceMs) lets the fast path deliver first
 * - failures increment attempts; after maxAttempts the event is moved to
 *   deadLetteredEvents and is NEVER deleted or treated as delivered
 */

import type { IEventBus } from "../domains/investigation/interfaces.js";
import {
  MongoInvestigationRepository,
  pendingEventToDomain,
} from "./MongoInvestigationRepository.js";

export interface InvestigationOutboxRelayConfig {
  /** Poll interval for start(). */
  intervalMs?: number;
  /** Maximum documents claimed per tick. */
  batchSize?: number;
  /** Duration of the document lease. */
  leaseMs?: number;
  /** Failed attempts before an event is dead-lettered. */
  maxAttempts?: number;
  /** Do not claim events younger than this; lets the fast path deliver first. */
  graceMs?: number;
  /** Injectable clock (ms since epoch) for deterministic tests. */
  clock?: () => number;
}

const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_GRACE_MS = 5000;

export class InvestigationOutboxRelay {
  private readonly _intervalMs: number;
  private readonly _batchSize: number;
  private readonly _leaseMs: number;
  private readonly _maxAttempts: number;
  private readonly _graceMs: number;
  private readonly _clock: () => number;
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _processing = false;
  private _started = false;

  constructor(
    private readonly _eventBus: IEventBus,
    private readonly _repo: MongoInvestigationRepository,
    config: InvestigationOutboxRelayConfig = {},
  ) {
    this._intervalMs = config.intervalMs ?? DEFAULT_INTERVAL_MS;
    this._batchSize = config.batchSize ?? DEFAULT_BATCH_SIZE;
    this._leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
    this._maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this._graceMs = config.graceMs ?? DEFAULT_GRACE_MS;
    this._clock = config.clock ?? Date.now;
  }

  start(): void {
    if (this._started) return;
    this._started = true;
    this._timer = setInterval(() => {
      void this.tick().catch((error) => {
        console.error("[InvestigationOutboxRelay] tick failed", error);
      });
    }, this._intervalMs);
    this._timer.unref?.();
  }

  stop(): void {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._started = false;
  }

  /** Runs one relay sweep. Public and awaitable for tests. */
  async tick(): Promise<void> {
    if (this._processing) return;
    this._processing = true;

    try {
      const { claimed, investigationIds } = await this._repo.claimPendingEvents(
        this._batchSize,
        this._leaseMs,
        this._graceMs,
        new Date(this._clock()),
      );

      try {
        for (const { investigationId, event } of claimed) {
          const attempts = event.attempts ?? 0;

          if (attempts >= this._maxAttempts) {
            console.error(
              "[InvestigationOutboxRelay] dead-lettering event after max attempts",
              {
                investigationId,
                eventId: event.eventId,
                eventType: event.eventType,
                attempts,
                lastError: event.lastError,
              },
            );
            await this._repo.deadLetterPendingEvent(
              investigationId,
              event.eventId,
              event.lastError ?? "max attempts exceeded",
            );
            continue;
          }

          try {
            await this._eventBus.publish(pendingEventToDomain(event));
            await this._repo.removePendingEvents(investigationId, [event.eventId]);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const nextAttempts = attempts + 1;

            if (nextAttempts >= this._maxAttempts) {
              console.error(
                "[InvestigationOutboxRelay] dead-lettering event after failed attempt reached max",
                {
                  investigationId,
                  eventId: event.eventId,
                  eventType: event.eventType,
                  attempts: nextAttempts,
                  error: message,
                },
              );
              await this._repo.deadLetterPendingEvent(investigationId, event.eventId, message);
            } else {
              console.error(
                "[InvestigationOutboxRelay] publish failed; will retry",
                {
                  investigationId,
                  eventId: event.eventId,
                  eventType: event.eventType,
                  attempts: nextAttempts,
                  error: message,
                },
              );
              await this._repo.recordPendingEventFailure(investigationId, event.eventId, message);
            }
          }
        }
      } finally {
        await this._repo.releaseRelayClaim(investigationIds).catch((error) => {
          console.error("[InvestigationOutboxRelay] failed to release relay claims", error);
        });
      }
    } finally {
      this._processing = false;
    }
  }
}
