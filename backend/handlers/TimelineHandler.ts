/**
 * Investigation Domain - Timeline Handler
 *
 * Listens to domain events and creates corresponding timeline entries.
 * This handler ensures all domain events are recorded in the investigation timeline
 * without requiring manual timeline creation in the InvestigationService.
 *
 * Design:
 * - Subscribes to all domain events via wildcard
 * - Maps domain event types to timeline event types
 * - Creates timeline entries with appropriate descriptions
 * - Stores timeline event IDs for later association with investigations
 */

import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import type { InvestigationId, TimelineEventId } from "../domains/investigation/types.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { timelineIdentityFor } from "../domains/investigation/timelineIdentity.js";

const EVENT_TO_TIMELINE_TYPE: Record<string, TimelineEventType> = {
  InvestigationCreated: TimelineEventType.InvestigationCreated,
  // InvestigationStarted is intentionally NOT mapped: InvestigationService
  // already records a StatusChanged entry synchronously when starting.
  // Mapping it here would create a duplicate timeline entry.
  StatusChanged: TimelineEventType.StatusChanged,
  EvidenceAdded: TimelineEventType.EvidenceAdded,
  FindingAdded: TimelineEventType.FindingAdded,
  InvestigationResolved: TimelineEventType.Resolved,
  InvestigationReopened: TimelineEventType.Reopened,
  ConversationAssociated: TimelineEventType.Associated,
  RunbookAttached: TimelineEventType.RunbookGenerated,
  ReportGenerated: TimelineEventType.ReportGenerated,
  InvestigationCompleted: TimelineEventType.Completed,
  InvestigationArchived: TimelineEventType.Archived,
};

export class TimelineHandler implements IEventHandler {
  private readonly _timelineService: TimelineService;
  private readonly _timelineEventIds: Map<InvestigationId, TimelineEventId[]> = new Map();

  constructor(timelineService: TimelineService) {
    this._timelineService = timelineService;
  }

  async handle(event: IDomainEvent): Promise<void> {
    const timelineType = EVENT_TO_TIMELINE_TYPE[event.eventType];
    if (!timelineType) {
      return;
    }

    const description = this.buildDescription(event);
    const metadata = this.extractMetadata(event);

    // Shared deterministic identity. The service uses the same helper for the
    // row it writes after persist, so fast path and relay converge on ONE row.
    const identity = timelineIdentityFor(event);

    const timelineEvent = await this._timelineService.recordIdempotent(
      {
        investigationId: event.investigationId,
        type: timelineType,
        description,
        ...(metadata !== undefined ? { metadata } : {}),
      },
      identity,
    );

    console.log(
      `[Timeline] Created | investigation=${event.investigationId} | type=${timelineType}`,
    );

    const ids = this._timelineEventIds.get(event.investigationId) ?? [];
    if (!ids.includes(timelineEvent.id)) {
      ids.push(timelineEvent.id);
      this._timelineEventIds.set(event.investigationId, ids);
    }
  }

  getTimelineEventIds(investigationId: InvestigationId): TimelineEventId[] {
    return this._timelineEventIds.get(investigationId) ?? [];
  }

  clearTimelineEventIds(investigationId: InvestigationId): void {
    this._timelineEventIds.delete(investigationId);
  }

  private buildDescription(event: IDomainEvent): string {
    const payload = event.payload as Record<string, unknown> | undefined;
    switch (event.eventType) {
      case "InvestigationCreated": {
        const title = payload?.title;
        const severity = payload?.severity;
        if (typeof title === "string" && typeof severity === "string") {
          return `Investigation "${title}" created with severity ${severity}`;
        }
        return "Investigation created";
      }
      case "InvestigationStarted":
        return `Investigation started by ${payload?.startedBy ?? "system"}`;
      case "StatusChanged":
        return `Status changed to ${payload?.to ?? "unknown"}`;
      case "EvidenceAdded":
        return `Evidence ${payload?.evidenceId ?? ""} attached`;
      case "FindingAdded":
        return `Finding "${payload?.title ?? ""}" added`;
      case "RunbookAttached":
        return `Runbook ${payload?.runbookId ?? ""} attached`;
      case "ReportGenerated":
        return "Investigation report generated";
      case "InvestigationResolved":
        return `Investigation resolved by ${payload?.resolvedBy ?? "unknown"}`;
      case "InvestigationReopened":
        return `Investigation reopened by ${payload?.reopenedBy ?? "unknown"}`;
      case "ConversationAssociated": {
        const level = payload?.level;
        if (typeof level === "string" && level.length > 0) {
          return `Linked to Slack conversation (via ${level} match)`;
        }
        return `Linked to Slack conversation <#${payload?.channelId ?? "unknown"}>`;
      }
      case "InvestigationCompleted":
        return "Investigation completed";
      case "InvestigationArchived":
        return "Investigation archived";
      default:
        return `Event: ${event.eventType}`;
    }
  }

  private extractMetadata(event: IDomainEvent): Record<string, unknown> | undefined {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload || Object.keys(payload).length === 0) {
      return undefined;
    }
    // Keep metadata identical to the service's canonical timeline records so
    // whichever path records first does not change the row content.
    switch (event.eventType) {
      case "InvestigationCreated": {
        const trigger = payload.trigger;
        if (trigger && typeof trigger === "object") {
          const source = (trigger as Record<string, unknown>).source;
          if (typeof source === "string") return { triggerSource: source };
        }
        return undefined;
      }
      case "StatusChanged": {
        const to = payload.to;
        return typeof to === "string" ? { status: to } : undefined;
      }
      case "FindingAdded": {
        // The service's canonical row stores findingId + confidence only; the
        // title is description-only. Drop it so a relay replay after a crash
        // produces a byte-identical row.
        const findingId = payload.findingId;
        const confidence = payload.confidence;
        return {
          ...(typeof findingId === "string" ? { findingId } : {}),
          ...(typeof confidence === "number" ? { confidence } : {}),
        };
      }
      case "ConversationAssociated": {
        // Match the service's canonical metadata: association level plus the
        // conversation coordinates. userId is event-only and is intentionally
        // not copied into the timeline row.
        const { level, teamId, channelId, threadTs, rootMessageTs } = payload;
        return {
          ...(typeof level === "string" ? { level } : {}),
          teamId: typeof teamId === "string" ? teamId : "",
          channelId: typeof channelId === "string" ? channelId : "",
          threadTs: typeof threadTs === "string" ? threadTs : "",
          rootMessageTs: typeof rootMessageTs === "string" ? rootMessageTs : "",
        };
      }
      default:
        return payload;
    }
  }
}
