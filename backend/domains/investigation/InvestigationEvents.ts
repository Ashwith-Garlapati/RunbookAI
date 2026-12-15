/**
 * Investigation Domain - Domain Events
 *
 * Defines all domain events that the Investigation aggregate can emit.
 * These are INTERNAL domain events — not API or HTTP events.
 *
 * Domain events drive:
 * - Timeline recording (via TimelineService)
 * - External notifications (via IEventBus consumers)
 * - Audit logging
 * - Cross-domain integration
 *
 * The union type InvestigationDomainEvent ensures exhaustive handling.
 */

import type { IDomainEvent } from "./interfaces.js";
import type {
  InvestigationId,
  EvidenceId,
  FindingId,
  RunbookId,
  ReportId,
} from "./types.js";
import type { InvestigationStatus } from "./InvestigationStatus.js";
import type { Trigger } from "./Trigger.js";

// --- Event Payloads ---

export interface InvestigationCreatedPayload {
  readonly title: string;
  readonly severity: string;
  readonly trigger: Trigger;
}

export interface InvestigationStartedPayload {
  readonly startedBy: string;
}

export interface StatusChangedPayload {
  readonly from: InvestigationStatus;
  readonly to: InvestigationStatus;
}

export interface EvidenceAddedPayload {
  readonly evidenceId: EvidenceId;
}

export interface FindingAddedPayload {
  readonly findingId: FindingId;
}

export interface RunbookAttachedPayload {
  readonly runbookId: RunbookId;
}

export interface ReportGeneratedPayload {
  readonly reportId: ReportId;
}

export interface InvestigationResolvedPayload {
  readonly resolvedBy: string;
}

export interface InvestigationReopenedPayload {
  readonly reopenedBy: string;
}

export interface ConversationAssociatedPayload {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly rootMessageTs: string;
  readonly userId: string;
}

export interface MetadataUpdatedPayload {
  readonly key: string;
  readonly value: unknown;
}

// --- Event Interfaces ---

export interface InvestigationCreatedEvent extends IDomainEvent {
  readonly eventType: "InvestigationCreated";
  readonly payload: InvestigationCreatedPayload;
  readonly version: number;
}

export interface InvestigationStartedEvent extends IDomainEvent {
  readonly eventType: "InvestigationStarted";
  readonly payload: InvestigationStartedPayload;
  readonly version: number;
}

export interface StatusChangedEvent extends IDomainEvent {
  readonly eventType: "StatusChanged";
  readonly payload: StatusChangedPayload;
  readonly version: number;
}

export interface EvidenceAddedEvent extends IDomainEvent {
  readonly eventType: "EvidenceAdded";
  readonly payload: EvidenceAddedPayload;
  readonly version: number;
}

export interface FindingAddedEvent extends IDomainEvent {
  readonly eventType: "FindingAdded";
  readonly payload: FindingAddedPayload;
  readonly version: number;
}

export interface RunbookAttachedEvent extends IDomainEvent {
  readonly eventType: "RunbookAttached";
  readonly payload: RunbookAttachedPayload;
  readonly version: number;
}

export interface ReportGeneratedEvent extends IDomainEvent {
  readonly eventType: "ReportGenerated";
  readonly payload: ReportGeneratedPayload;
  readonly version: number;
}

export interface InvestigationCompletedEvent extends IDomainEvent {
  readonly eventType: "InvestigationCompleted";
  readonly payload: Record<string, never>;
  readonly version: number;
}

export interface InvestigationResolvedEvent extends IDomainEvent {
  readonly eventType: "InvestigationResolved";
  readonly payload: InvestigationResolvedPayload;
  readonly version: number;
}

export interface InvestigationReopenedEvent extends IDomainEvent {
  readonly eventType: "InvestigationReopened";
  readonly payload: InvestigationReopenedPayload;
  readonly version: number;
}

export interface InvestigationArchivedEvent extends IDomainEvent {
  readonly eventType: "InvestigationArchived";
  readonly payload: Record<string, never>;
  readonly version: number;
}

export interface ConversationAssociatedEvent extends IDomainEvent {
  readonly eventType: "ConversationAssociated";
  readonly payload: ConversationAssociatedPayload;
  readonly version: number;
}

export interface MetadataUpdatedEvent extends IDomainEvent {
  readonly eventType: "MetadataUpdated";
  readonly payload: MetadataUpdatedPayload;
  readonly version: number;
}

// --- Discriminated Union ---

export type InvestigationDomainEvent =
  | InvestigationCreatedEvent
  | InvestigationStartedEvent
  | StatusChangedEvent
  | EvidenceAddedEvent
  | FindingAddedEvent
  | RunbookAttachedEvent
  | ReportGeneratedEvent
  | InvestigationResolvedEvent
  | InvestigationReopenedEvent
  | InvestigationCompletedEvent
  | InvestigationArchivedEvent
  | ConversationAssociatedEvent
  | MetadataUpdatedEvent;
