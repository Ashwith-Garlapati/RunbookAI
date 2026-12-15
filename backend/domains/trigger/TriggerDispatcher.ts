/**
 * Trigger Domain - Trigger Dispatcher
 *
 * Receives validated Triggers and dispatches them to InvestigationService.
 * The dispatcher is the final step in the trigger pipeline.
 *
 * Responsibilities:
 * - Receive Trigger
 * - Call InvestigationService.createInvestigation()
 * - Return Investigation ID
 * - Publish any trigger-related events if necessary
 * - Enforce idempotency for Slack deliveries (event_id / trigger_id)
 *
 * `dispatch(trigger, { associate: true })` routes mention/shortcut triggers
 * through InvestigationService.createOrAssociateInvestigation() so existing
 * active investigations are reused instead of duplicated. The slash-command
 * path calls dispatch() WITHOUT the flag and always creates a clean
 * investigation.
 *
 * The dispatcher does NOT:
 * - Call AI
 * - Generate runbooks
 * - Manipulate Investigation state directly
 * - Access MongoDB directly
 * - Contain association business logic (that lives in InvestigationService)
 */

import type { Trigger } from "../investigation/Trigger.js";
import type { InvestigationService, InvestigationAcquisition, InvestigationContext } from "../investigation/InvestigationService.js";
import { IdempotencyConflictError, MissingIdempotencyTeamError } from "../investigation/InvestigationStatus.js";
import type { UserId } from "../investigation/types.js";
import type { ITriggerDispatcher } from "./interfaces.js";
import type { IIdempotencyStore } from "../incident/IncidentRepository.js";
import type {
  TriggerDispatchResult,
  TriggerDispatchCreated,
  TriggerDispatchExistingIdempotent,
  TriggerDispatchDuplicateInProgress,
  TriggerDispatchRejected,
  TriggerDispatchFailed,
} from "./interfaces.js";

export class TriggerDispatcher implements ITriggerDispatcher {
  private readonly _investigationService: InvestigationService;
  private readonly _idempotencyStore: IIdempotencyStore | undefined;

  constructor(investigationService: InvestigationService, idempotencyStore?: IIdempotencyStore) {
    this._investigationService = investigationService;
    this._idempotencyStore = idempotencyStore;
  }

  /**
   * Dispatches a trigger to create (or reuse) an investigation.
   *
   * @param trigger - The validated Trigger object
   * @param options - When `associate` is true the trigger is matched against
   *                  existing active investigations via the conversation
   *                  context extracted from the trigger (used by mentions and
   *                  the shortcut). When false/omitted a clean investigation
   *                  is always created (used by slash commands).
   * @returns TriggerDispatchResult with explicit result kind and investigation ID
   */
  async dispatch(trigger: Trigger, options?: { associate?: boolean }): Promise<TriggerDispatchResult> {
    // ---- Idempotency check for Slack deliveries ----
    // The SlackMentionAdapter extracts event_id into metadata.slackEventId
    // The SlackSlashCommandAdapter extracts trigger_id into metadata.slackTriggerId
    const deliveryId = (trigger.metadata.slackEventId as string) ?? (trigger.metadata.slackTriggerId as string);
    const teamId = (trigger.metadata.slackTeamId as string) ?? (trigger.payload.teamId as string) ?? "";
    const kind = trigger.source === "slack" ? trigger.type : trigger.source;

    if (this._idempotencyStore && deliveryId && teamId) {
      // TTL of 1 hour for idempotency window
      const claimed = await this._idempotencyStore.claim(teamId, deliveryId, 3600);
      if (!claimed) {
        // Duplicate delivery - we can't know the investigation ID without
        // looking it up, so return DUPLICATE_IN_PROGRESS. The caller can
        // retry or query for the investigation if needed.
        return {
          kind: "DUPLICATE_IN_PROGRESS",
          triggerId: trigger.id,
          triggerSource: trigger.source,
          triggerType: trigger.type,
        };
      }
    }

    try {
      const acquisition = await this.acquire(trigger, options?.associate === true);

      if (acquisition.kind === "needs_choice") {
        return {
          kind: "REJECTED",
          triggerId: trigger.id,
          triggerSource: trigger.source,
          triggerType: trigger.type,
          error: "Multiple candidate investigations found; user must choose",
          candidates: acquisition.candidates.map((candidate) => ({
            investigationId: candidate.id,
            title: candidate.title,
            status: candidate.status,
            createdAt: candidate.createdAt,
          })),
        };
      }

      const investigation = acquisition.investigation;
      const isReused = acquisition.kind === "reused";

      return {
        kind: isReused ? "EXISTING_IDEMPOTENT_RESULT" : "CREATED",
        triggerId: trigger.id,
        triggerSource: trigger.source,
        triggerType: trigger.type,
        investigationId: investigation.id,
        status: investigation.status,
      };
    } catch (error) {
      // Release idempotency key on failure so retry can proceed
      if (this._idempotencyStore && deliveryId && teamId) {
        await this._idempotencyStore.release(teamId, deliveryId).catch(() => {});
      }

      // An idempotency conflict means the same key was reused with a different
      // payload. Surface it as a terminal failure with the aggregate's message
      // instead of letting it fall through the generic string matching.
      if (error instanceof IdempotencyConflictError) {
        return {
          kind: "FAILED",
          triggerId: trigger.id,
          triggerSource: trigger.source,
          triggerType: trigger.type,
          error: error.message,
        };
      }

      if (error instanceof MissingIdempotencyTeamError) {
        return {
          kind: "FAILED",
          triggerId: trigger.id,
          triggerSource: trigger.source,
          triggerType: trigger.type,
          error: error.message,
        };
      }

      const message = error instanceof Error ? error.message : "Unknown error";

      // Check if it's a known rejection reason (validation, auth, etc.)
      if (message.includes("validation") || message.includes("unauthorized") || message.includes("forbidden")) {
        return {
          kind: "REJECTED",
          triggerId: trigger.id,
          triggerSource: trigger.source,
          triggerType: trigger.type,
          error: message,
        };
      }

      return {
        kind: "FAILED",
        triggerId: trigger.id,
        triggerSource: trigger.source,
        triggerType: trigger.type,
        error: message,
      };
    }
  }

  /**
   * Acquires an investigation for the trigger, either by reusing an existing
   * active one (when association is requested) or by creating a new one.
   */
  private async acquire(
    trigger: Trigger,
    associate: boolean,
  ): Promise<InvestigationAcquisition> {
    // Extract idempotency key from Slack delivery metadata
    const deliveryId = (trigger.metadata.slackEventId as string) ?? (trigger.metadata.slackTriggerId as string);
    const teamId = String(trigger.metadata.slackTeamId ?? trigger.payload.teamId ?? "");
    const base = {
      title: this.extractTitle(trigger),
      description: this.extractDescription(trigger),
      severity: this.extractSeverity(trigger),
      trigger,
      createdBy: trigger.actor as UserId,
      metadata: this.buildMetadata(trigger),
      idempotencyKey: deliveryId,
    };
    const context = teamId ? { teamId, actor: trigger.actor } : undefined;

    if (!associate) {
      const investigation = await this._investigationService.createInvestigation({
        ...base,
        ...(context ? { context } : {}),
      });
      return { kind: "created", investigation };
    }

    return this._investigationService.createOrAssociateInvestigation({
      ...base,
      conversation: this.extractConversationContext(trigger),
      ...(context ? { context } : {}),
    });
  }

  /**
   * Normalizes the Slack conversation context captured by the adapters into
   * canonical metadata keys (teamId / channelId / threadTs / rootMessageTs).
   * The canonical keys win over the raw adapter keys so every trigger that
   * carries Slack context is queryable for association.
   */
  private buildMetadata(trigger: Trigger): Record<string, unknown> {
    return {
      triggerSource: trigger.source,
      triggerType: trigger.type,
      ...trigger.metadata,
      ...this.extractConversationContext(trigger),
    };
  }

  /**
   * Extracts the Slack conversation context from a trigger payload/metadata
   * when it exists. Empty strings mean the field is unavailable.
   */
  private extractConversationContext(trigger: Trigger): {
    teamId: string;
    channelId: string;
    threadTs: string;
    rootMessageTs: string;
  } {
    const payload = trigger.payload;
    const metadata = trigger.metadata;
    return {
      teamId: String(metadata.slackTeamId ?? payload.teamId ?? ""),
      channelId: String(metadata.slackChannelId ?? payload.channel ?? ""),
      threadTs: String(metadata.threadTs ?? payload.threadTs ?? ""),
      rootMessageTs: String(metadata.messageTs ?? payload.messageTs ?? ""),
    };
  }

  /**
   * Extracts a title from the trigger payload.
   * Falls back to a default title based on source and type.
   */
  private extractTitle(trigger: Trigger): string {
    const payload = trigger.payload;

    // Check for explicit title in payload
    if (typeof payload.title === "string" && payload.title.trim().length > 0) {
      return payload.title;
    }

    // Check for text (common in Slack)
    if (typeof payload.text === "string" && payload.text.trim().length > 0) {
      const text = payload.text.trim();
      // Truncate long texts
      return text.length > 100 ? `${text.substring(0, 97)}...` : text;
    }

    // Check for mention message text (Slack @RunbookAI mentions)
    if (typeof payload.messageText === "string" && payload.messageText.trim().length > 0) {
      const text = payload.messageText.trim();
      return text.length > 100 ? `${text.substring(0, 97)}...` : text;
    }

    // Default title based on source and type
    return `Investigation from ${trigger.source} ${trigger.type}`;
  }

  /**
   * Extracts a description from the trigger payload.
   */
  private extractDescription(trigger: Trigger): string {
    const payload = trigger.payload;

    // Check for explicit description in payload
    if (typeof payload.description === "string" && payload.description.trim().length > 0) {
      return payload.description;
    }

    // Use text as description
    if (typeof payload.text === "string" && payload.text.trim().length > 0) {
      return payload.text.trim();
    }

    // Use mention message text as description
    if (typeof payload.messageText === "string" && payload.messageText.trim().length > 0) {
      return payload.messageText.trim();
    }

    // Default description
    return `Investigation triggered by ${trigger.actor} via ${trigger.source} ${trigger.type}`;
  }

  /**
   * Extracts severity from the trigger payload.
   * Defaults to "medium" if not specified.
   */
  private extractSeverity(trigger: Trigger): string {
    const payload = trigger.payload;

    if (typeof payload.severity === "string" && payload.severity.trim().length > 0) {
      return payload.severity.toLowerCase();
    }

    return "medium";
  }
}