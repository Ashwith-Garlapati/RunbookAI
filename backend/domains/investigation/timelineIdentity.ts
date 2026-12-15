/**
 * Investigation Domain - Timeline Identity
 *
 * ONE deterministic identity implementation shared by the InvestigationService
 * (fast path) and TimelineHandler (relay / redelivery). Both paths must derive
 * the same timeline row id from the same domain event so that whichever runs
 * first, the other is an idempotent replay instead of a duplicate row.
 *
 * Format:
 * - "investigation-created" for the creation event.
 * - `${kind}:v${version}` for the first event of a kind in a version bump.
 * - `${kind}:v${version}:${index}` for later events of the same kind (so two
 *   same-kind events in one version do not collapse into one row).
 * - `event:${eventId}` only for legacy events that carry no version.
 *
 * Domain-only: this module must not import infrastructure.
 */

import type { IDomainEvent } from "./interfaces.js";

/** Domain event type -> stable timeline kind. */
const EVENT_TO_IDENTITY_KIND: Record<string, string> = {
  InvestigationCreated: "investigation-created",
  InvestigationStarted: "started",
  StatusChanged: "status",
  EvidenceAdded: "evidence",
  FindingAdded: "finding",
  InvestigationResolved: "resolved",
  InvestigationReopened: "reopened",
  ConversationAssociated: "associated",
  RunbookAttached: "runbook",
  ReportGenerated: "report",
  InvestigationCompleted: "completed",
  InvestigationArchived: "archived",
  MetadataUpdated: "metadata",
};

export { EVENT_TO_IDENTITY_KIND };

function isOmittedIndex(index: number | string | undefined): boolean {
  return index === undefined || index === "" || index === 0 || index === "0";
}

/**
 * Computes the deterministic identity for a known kind/version/index.
 * Used by the service when it already knows the kind of the row it is writing.
 */
export function timelineIdentityForKind(
  kind: string,
  version: number,
  index?: number | string,
): string {
  if (kind === "investigation-created") {
    return "investigation-created";
  }
  return isOmittedIndex(index)
    ? `${kind}:v${version}`
    : `${kind}:v${version}:${String(index)}`;
}

/**
 * Computes the deterministic identity for a domain event. The event id format
 * is `${investigationId}:${version}:${index}`; the index suffix is reused here
 * so identity does not depend on delivery order.
 */
export function timelineIdentityFor(event: IDomainEvent & { readonly version?: number }): string {
  const version = event.version;
  if (typeof version !== "number" || version <= 0) {
    // Legacy event without a persisted version: preserve the old behaviour.
    return `event:${event.eventId}`;
  }

  const kind = EVENT_TO_IDENTITY_KIND[event.eventType] ?? event.eventType.toLowerCase();
  if (typeof event.index === "number") {
    return timelineIdentityForKind(kind, version, event.index);
  }

  // Legacy pending event without an index: fall back to the event-id suffix.
  const parts = String(event.eventId).split(":");
  const index = parts.length >= 3 ? parts[parts.length - 1] : undefined;
  return timelineIdentityForKind(kind, version, index);
}
