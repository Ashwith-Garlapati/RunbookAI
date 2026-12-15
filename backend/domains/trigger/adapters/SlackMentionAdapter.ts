/**
 * Trigger Layer - Slack @RunbookAI Mention Adapter
 *
 * Converts Slack @RunbookAI mention events into Trigger objects.
 * Supports: @RunbookAI investigate checkout API failures
 *
 * Slack mention event payload format (app_mention event inside envelope):
 * {
 *   token: "verification_token",
 *   team_id: "T12345",
 *   api_app_id: "A12345",
 *   event: {
 *     type: "app_mention",
 *     user: "U12345",
 *     text: "<@U_BOT_ID> investigate checkout API failures",
 *     ts: "1234567890.123456",
 *     channel: "C12345",
 *     thread_ts: "..." (optional, if in a thread)
 *     team: "T12345"
 *   },
 *   type: "event_callback",
 *   event_id: "EV1234567890",  <-- THIS is the Slack delivery ID for idempotency
 *   event_time: 1234567890,
 * }
 *
 * This adapter supports starting investigations from:
 * - A standalone message
 * - An existing incident discussion thread
 */

import { randomUUID } from "node:crypto";

import { Trigger } from "../../investigation/Trigger.js";
import { TriggerSource } from "../../investigation/TriggerSource.js";
import { TriggerType } from "../../investigation/TriggerType.js";
import type { TriggerId } from "../../investigation/types.js";
import type { ITriggerAdapter } from "../interfaces.js";

/** Inner Slack app_mention event (the event.event payload). */
interface SlackMentionEvent {
  type?: string;
  user?: string;
  text?: string;
  ts?: string;
  channel?: string;
  thread_ts?: string;
  team?: string;
  api_app_id?: string;
  bot_id?: string;
  [key: string]: unknown;
}

/** Full Slack Events API envelope containing the event and delivery metadata. */
interface SlackEventEnvelope {
  token?: string;
  team_id?: string;
  api_app_id?: string;
  event: SlackMentionEvent;
  type?: string;
  event_id?: string;        // <-- Slack delivery ID for idempotency
  event_time?: number;
  [key: string]: unknown;
}

export class SlackMentionAdapter implements ITriggerAdapter {
  readonly source = TriggerSource.Slack;
  readonly type = TriggerType.Mention;

  /**
   * Converts a Slack mention event (inner event or full envelope) into a Trigger.
   * Returns null if the event is missing required fields.
   *
   * Accepts both:
   * - The inner event object (for backward compatibility with existing callers)
   * - The full Slack Events API envelope (to extract event_id for idempotency)
   */
  adapt(rawEvent: unknown): Trigger | null {
    // Detect if this is a full envelope (has event_id at top level) or inner event
    const envelope = rawEvent as SlackEventEnvelope;
    const event = envelope.event ?? rawEvent; // fallback to rawEvent if no envelope.event
    const eventId = envelope.event_id; // Will be undefined if caller passed inner event
    const teamId = event.team ?? envelope.team_id;

    // Validate required fields
    if (!event.user || !event.channel || !event.text) {
      return null;
    }

    // Ignore bot messages to prevent loops
    if (event.bot_id) {
      return null;
    }

    // Extract the actual message text (remove the @mention)
    const messageText = this.extractMessageText(event.text);

    if (messageText.trim().length === 0) {
      return null;
    }

    const id = randomUUID() as TriggerId;

    // Thread identification logic:
    // - Root message: no thread_ts field, but its ts IS the thread identifier
    // - Reply in thread: has thread_ts = root's ts
    // We store the thread identifier (root ts) in threadTs for BOTH root and reply
    const threadIdentifier = event.thread_ts ?? event.ts;

    return Trigger.reconstitute({
      id,
      source: TriggerSource.Slack,
      type: TriggerType.Mention,
      actor: event.user,
      payload: {
        messageText,
        messageTs: event.ts,
        threadTs: threadIdentifier,
        channel: event.channel,
        teamId,
        apiAppId: event.api_app_id,
        originalText: event.text,
      },
      timestamp: new Date(),
      metadata: {
        slackUserId: event.user,
        slackChannelId: event.channel,
        slackTeamId: teamId,
        messageTs: event.ts,
        threadTs: threadIdentifier,
        isThread: !!event.thread_ts,
        // Include event_id for idempotency if available
        ...(eventId ? { slackEventId: eventId } : {}),
      },
    });
  }

  /**
   * Extracts the message text after the @mention.
   * Removes the @RunbookAI mention from the beginning of the text.
   */
  private extractMessageText(text: string): string {
    // Remove @mentions (pattern: <@U12345>, <@W12345>, <@U_BOT_ID>, etc.)
    const withoutMentions = text.replace(/<@[UW][A-Za-z0-9_]+>/g, "").trim();
    return withoutMentions;
  }
}
