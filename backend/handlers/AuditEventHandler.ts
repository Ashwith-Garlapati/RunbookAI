import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import { BoundedSet } from "../infrastructure/BoundedSet.js";

export class AuditEventHandler implements IEventHandler {
  private readonly _seen = new BoundedSet(10_000);

  async handle(event: IDomainEvent): Promise<void> {
    if (this._seen.has(event.eventId)) return;
    this._seen.add(event.eventId);
    console.log(
      `[Audit] ${event.eventType} | investigation=${event.investigationId} | at=${event.occurredAt.toISOString()}`,
    );
  }
}
