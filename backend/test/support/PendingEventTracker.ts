import type { Investigation } from "../../domains/investigation/Investigation.js";

/**
 * Test-only ledger that mirrors the durable pendingEvents behaviour of
 * MongoInvestigationRepository: every create/update records the aggregate's
 * uncommitted event ids, and only successfully delivered ids are removed.
 *
 * Using one helper in all in-memory repositories prevents a fake from silently
 * implementing removePendingEvents as a no-op (which hid the December 14
 * `this._repository.removePendingEvents is not a function` runtime failure).
 */
export class PendingEventTracker {
  private readonly _pending = new Map<string, Set<string>>();

  record(investigation: Investigation): void {
    const pending = this._pending.get(investigation.id) ?? new Set<string>();
    for (const event of investigation.peekEvents()) {
      pending.add(event.eventId);
    }
    this._pending.set(investigation.id, pending);
  }

  remove(investigationId: string, eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    const pending = this._pending.get(investigationId);
    if (!pending) return;

    for (const eventId of eventIds) pending.delete(eventId);
    if (pending.size === 0) this._pending.delete(investigationId);
  }

  list(investigationId: string): string[] {
    return [...(this._pending.get(investigationId) ?? [])];
  }

  forget(investigationId: string): void {
    this._pending.delete(investigationId);
  }

  clear(): void {
    this._pending.clear();
  }
}
