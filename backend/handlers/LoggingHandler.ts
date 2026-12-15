/**
 * Investigation Domain - Logging Handler
 *
 * Logs all domain events to console for debugging and monitoring.
 * This handler provides visibility into domain event flow without
 * coupling to any specific logging infrastructure.
 *
 * Security: event payloads are intentionally NOT logged. Payloads may contain
 * trigger data (channel IDs, message text) and must never leak into logs.
 *
 * In production, this could be replaced with a handler that sends
 * events to a logging service (e.g., Datadog, CloudWatch, ELK).
 */

import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import { BoundedSet } from "../infrastructure/BoundedSet.js";

export class LoggingHandler implements IEventHandler {
  private readonly _seen = new BoundedSet(10_000);

  async handle(event: IDomainEvent): Promise<void> {
    if (this._seen.has(event.eventId)) return;
    this._seen.add(event.eventId);
    console.log(
      `[DomainEvent] ${event.eventType} | investigation=${event.investigationId} | at=${event.occurredAt.toISOString()}`,
    );
  }
}
