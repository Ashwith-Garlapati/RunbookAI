/**
 * Slack Handlers - Trigger Layer Integration
 *
 * Every Slack event flows through the Trigger Layer pipeline:
 *
 *   Slack Event → Handler → Registry → Adapter → Factory → Validator → Dispatcher → InvestigationService
 *
 * Handlers ONLY:
 * - Receive the Slack payload
 * - Find the matching adapter from the registry
 * - Adapt / validate / dispatch (investigate intent) or route by intent
 * - Return a friendly Slack response
 *
 * @RunbookAI mentions are routed by intent (see services/MentionIntentDetector.ts):
 * - investigate → Trigger Layer pipeline (creates or reuses an investigation)
 * - question    → QuestionAnsweringService (read-only, never creates anything)
 * - resolve     → InvestigationService.resolveInvestigation() (explicit command)
 * - reopen      → InvestigationService.reopenInvestigation() (explicit command)
 * - help        → static help text
 * - unknown     → clarification request (nothing is mutated)
 *
 * Every conversational response to a @RunbookAI mention is EPHEMERAL
 * (client.chat.postEphemeral) - visible only to the requesting user. The
 * only public message in a mention flow is the durable investigation card
 * posted by SlackIncidentCardService (the investigation record itself is
 * never ephemeral).
 *
 * No handler may:
 * - Create investigations directly (dispatcher is the only path)
 * - Call Investigation constructors
 * - Read Slack thread history for slash commands
 * - Call AI / generate runbooks
 * - Log secrets (verification tokens, response URLs, OAuth tokens, API keys)
 */

import type { App } from "@slack/bolt";
import type { TriggerRegistry } from "../domains/trigger/TriggerRegistry.js";
import type { TriggerFactory } from "../domains/trigger/TriggerFactory.js";
import type { TriggerDispatcher } from "../domains/trigger/TriggerDispatcher.js";
import type {
  TriggerDispatchResult,
  TriggerDispatchCreated,
  TriggerDispatchExistingIdempotent,
  isSuccessfulDispatch,
} from "../domains/trigger/interfaces.js";
import type { Trigger } from "../domains/investigation/Trigger.js";
import type { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { InvestigationStatus } from "../domains/investigation/InvestigationStatus.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import type { MentionIntentDetector } from "../services/MentionIntentDetector.js";
import { MentionIntent } from "../services/MentionIntentDetector.js";
import type { QuestionAnsweringService } from "../services/QuestionAnsweringService.js";
import { SlackIncidentCardService } from "../services/SlackIncidentCardService.js";
import { formatStatus } from "../services/formatStatus.js";

export interface SlackHandlerDeps {
  registry: TriggerRegistry;
  factory: TriggerFactory;
  dispatcher: TriggerDispatcher;
  investigationService: InvestigationService;
  intentDetector: MentionIntentDetector;
  questionService: QuestionAnsweringService;
}

// ===========================
//  Registration
// ===========================

/**
 * Registers all Slack event handlers on the Bolt app.
 */
export function registerSlackHandlers(bolt: App, deps: SlackHandlerDeps): void {
  registerSlashCommandHandlers(bolt, deps);
  registerMentionHandler(bolt, deps);
  registerShortcutHandler(bolt, deps);
}

// ===========================
//  Slash Commands
// ===========================

function registerSlashCommandHandlers(bolt: App, deps: SlackHandlerDeps): void {
  // /investigate - direct investigation trigger.
  // Creates a clean investigation ONLY. No Slack history is read, no AI is
  // called, no runbook is generated, no channel is created, no pin.
  bolt.command("/investigate", async ({ command, ack, client }) => {
    await ack();

    const { registry, factory, dispatcher } = deps;
    const userId = command.user_id;
    const channelId = command.channel_id;

    log("Trigger", "Received", { Source: "Slack", Type: "SlashCommand", Command: "/investigate" });

    const adapter = registry.findAdapter(TriggerSource.Slack, TriggerType.SlashCommand);
    if (!adapter) {
      await replyUnavailable(client, userId, channelId);
      return;
    }

    try {
      const trigger = factory.create(adapter, command);
      log("Trigger", "Validated", { Source: "Slack", Type: "SlashCommand" });
      await replyWithDispatchResult(dispatcher, trigger, client, userId, channelId);
    } catch (error) {
      await replyFailure(client, userId, channelId);
    }
  });
}

// ===========================
//  @Mention - Intent Routing
// ===========================

function registerMentionHandler(bolt: App, deps: SlackHandlerDeps): void {
  bolt.event("app_mention", async ({ event, body, client }) => {
    const { registry, intentDetector } = deps;

    // Ignore bot messages to prevent loops
    if ((event as any).bot_id || (event as any).app_id) {
      return;
    }

    const userId = event.user;
    const channelId = event.channel;
    if (!userId || !channelId) {
      return;
    }

    log("Trigger", "Received", { Source: "Slack", Type: "Mention" });

    const adapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention);
    if (!adapter) {
      log("Trigger", "Ignored", { Source: "Slack", Type: "Mention", Reason: "NoAdapter" });
      return;
    }

    // Adapt WITHOUT dispatching: mentions are routed by intent first.
    // Empty mentions / mentions containing only the bot mention are ignored here.
    const trigger = adapter.adapt(event);
    if (!trigger) {
      log("Trigger", "Ignored", { Source: "Slack", Type: "Mention", Reason: "EmptyRequest" });
      return;
    }

    const messageText = String(trigger.payload.messageText ?? "");
    const { intent } = intentDetector.detect(messageText);
    log("Mention", "IntentDetected", { intent });

    switch (intent) {
      case MentionIntent.Investigate:
        await handleMentionInvestigate(deps, adapter, event, body, client, userId, channelId, trigger);
        return;
      case MentionIntent.Question:
        await handleMentionQuestion(deps, event, client, userId, channelId, messageText);
        return;
      case MentionIntent.Resolve:
        await handleMentionResolve(deps, event, client, userId, channelId);
        return;
      case MentionIntent.Reopen:
        await handleMentionReopen(deps, event, client, userId, channelId);
        return;
      case MentionIntent.Help:
        await replyHelp(client, userId, channelId, (event as any).thread_ts || event.ts);
        return;
      default:
        await replyClarification(client, userId, channelId, (event as any).thread_ts || event.ts);
    }
  });
}

async function handleMentionInvestigate(
  deps: SlackHandlerDeps,
  adapter: NonNullable<ReturnType<TriggerRegistry["findAdapter"]>>,
  event: any,
  envelope: unknown,
  client: any,
  userId: string,
  channelId: string,
  adaptedTrigger: Trigger,
): Promise<void> {
  const { factory, dispatcher, investigationService } = deps;
  // Card service is built per event from the authorized listener client —
  // never from a shared startup client (no Socket Mode token there).
  const cardService = new SlackIncidentCardService(client);

  try {
    // factory.create() re-adapts + validates through the Trigger Layer
    // Slack Bolt's `event` is only the inner app_mention payload. The full
    // Events API envelope is in `body` and contains event_id, which is the
    // durable delivery identity used for idempotency. Keep the inner event as
    // a compatibility fallback for tests/older adapters.
    const trigger = factory.create(adapter, envelope ?? event);
    log("Trigger", "Validated", { Source: "Slack", Type: "Mention" });

    // Mentions reuse an existing active investigation when one matches the
    // conversation (association handled by InvestigationService - not here).
    const result = await dispatcher.dispatch(trigger, { associate: true });

    // Handle explicit result kinds
    if (result.kind === "FAILED") {
      log("Investigation", "DispatchFailed", { kind: result.kind, error: result.error });
      await replyFailure(client, userId, channelId);
      return;
    }

    if (result.kind === "REJECTED") {
      // If there are candidates, ask the user to choose
      if (result.candidates && result.candidates.length > 0) {
        log("Investigation", "MultipleCandidates", { candidates: String(result.candidates.length) });
        const threadTs = (event as any).thread_ts || event.ts;
        await replyChooseInvestigation(client, channelId, userId, result.candidates, true);
        return;
      }
      log("Investigation", "DispatchRejected", { error: result.error });
      await replyFailure(client, userId, channelId);
      return;
    }

    if (result.kind === "DUPLICATE_IN_PROGRESS") {
      log("Investigation", "DuplicateDelivery", {});
      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        text: "⏳ This request is already being processed. Please wait...",
      });
      return;
    }

    // Successful dispatch - result has investigationId
    const investigation = result as TriggerDispatchCreated | TriggerDispatchExistingIdempotent;
    const isReused = investigation.kind === "EXISTING_IDEMPOTENT_RESULT";

    log("Investigation", isReused ? "Reused" : "Created", {
      investigation: investigation.investigationId,
      status: investigation.status,
      association: isReused ? "reused" : "created",
    });

    const threadTs = (event as any).thread_ts || event.ts;

    // Post the investigation card ONLY when a brand-new investigation was
    // created. Reused investigations are already tracked in the conversation,
    // so a duplicate card would be noisy. A card failure must never lose the
    // investigation confirmation. The card is the durable investigation
    // record - it stays PUBLIC; only the conversational confirmation below
    // is ephemeral.
    if (!isReused) {
      let cardTs: string | null = null;
      try {
        cardTs = await cardService.postInvestigationCard({
          channelId,
          threadTs,
          title: String(adaptedTrigger.payload.messageText ?? investigation.investigationId),
          investigationId: investigation.investigationId,
          status: investigation.status,
          pin: !!event.thread_ts,
        });

        if (cardTs) {
          await investigationService.updateInvestigationMetadata(
            investigation.investigationId,
            "slackCardTs",
            cardTs,
          );
        }
      } catch (error) {
        log("Slack", "CardPostFailed", { investigation: investigation.investigationId });
      }
    }

    await postEphemeralSafe(client, {
      channel: channelId,
      user: userId,
      thread_ts: threadTs,
      text: isReused ? "🔁 Investigation Reused" : "✅ Investigation Created",
      blocks: buildAcquiredBlocks(investigation),
    });
  } catch (error) {
    await replyFailure(client, userId, channelId);
  }
}

async function handleMentionQuestion(
  deps: SlackHandlerDeps,
  event: any,
  client: any,
  userId: string,
  channelId: string,
  question: string,
): Promise<void> {
  const { questionService } = deps;

  try {
    const result = await questionService.answer({
      question,
      channelId,
      threadTs: (event as any).thread_ts,
    });

    log("Question", "Answered", {
      investigation: result.investigationId,
      context: result.investigationId ? "linked" : "none",
    });

    // Question answers are ephemeral - only the requesting user sees them.
    await postEphemeralSafe(client, {
      channel: channelId,
      user: userId,
      thread_ts: (event as any).thread_ts || event.ts,
      text: result.answer,
    });
  } catch (error) {
    // Question answering never creates investigations; a failure here is safe
    // to surface as a friendly clarification.
    await replyClarification(client, userId, channelId, (event as any).thread_ts || event.ts);
  }
}

async function handleMentionResolve(
  deps: SlackHandlerDeps,
  event: any,
  client: any,
  userId: string,
  channelId: string,
): Promise<void> {
  const { investigationService } = deps;
  const threadTs = (event as any).thread_ts || event.ts;

  try {
    const investigation = await investigationService.findBySlackContext(
      channelId,
      (event as any).thread_ts,
    );

    if (!investigation) {
      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        thread_ts: threadTs,
        text:
          "I couldn't find a linked investigation in this conversation. " +
          "Start one with `/investigate <issue>` or `@RunbookAI investigate <issue>`.",
      });
      return;
    }

    if (investigation.status === InvestigationStatus.Resolved) {
      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        thread_ts: threadTs,
        text: `✅ *${investigation.title}* is already resolved (by ${investigation.resolvedBy ?? "unknown"}).`,
      });
      return;
    }

    const resolved = await investigationService.resolveInvestigation(investigation.id, userId);
    log("Investigation", "Resolved", { investigation: resolved.id });

    await postEphemeralSafe(client, {
      channel: channelId,
      user: userId,
      thread_ts: threadTs,
      text: "✅ Investigation Resolved",
      blocks: buildResolvedBlocks(resolved),
    });
  } catch (error) {
    await replyFailure(client, userId, channelId);
  }
}

async function handleMentionReopen(
  deps: SlackHandlerDeps,
  event: any,
  client: any,
  userId: string,
  channelId: string,
): Promise<void> {
  const { investigationService } = deps;
  const threadTs = (event as any).thread_ts || event.ts;

  try {
    const investigation = await investigationService.findBySlackContext(
      channelId,
      (event as any).thread_ts,
    );

    if (!investigation) {
      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        thread_ts: threadTs,
        text:
          "I couldn't find a linked investigation to reopen in this conversation. " +
          "Start one with `/investigate <issue>` or `@RunbookAI investigate <issue>`.",
      });
      return;
    }

    if (investigation.status !== InvestigationStatus.Resolved) {
      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        thread_ts: threadTs,
        text:
          `*${investigation.title}* is not Resolved (currently ${formatStatus(investigation.status)}) - ` +
          "only a resolved investigation can be reopened.",
      });
      return;
    }

    const reopened = await investigationService.reopenInvestigation(investigation.id, userId);
    log("Investigation", "Reopened", { investigation: reopened.id });

    await postEphemeralSafe(client, {
      channel: channelId,
      user: userId,
      thread_ts: threadTs,
      text: "🔓 Investigation Reopened",
      blocks: buildReopenedBlocks(reopened),
    });
  } catch (error) {
    await replyFailure(client, userId, channelId);
  }
}

// ===========================
//  Message Shortcut
// ===========================

function registerShortcutHandler(bolt: App, deps: SlackHandlerDeps): void {
  bolt.shortcut("investigate_with_runbookai", async ({ shortcut, ack, client }) => {
    await ack();

    const { registry, factory, dispatcher } = deps;
    const userId = shortcut.user.id;
    const channelId = (shortcut as any).channel?.id;

    if (!channelId) {
      return;
    }

    log("Trigger", "Received", { Source: "Slack", Type: "MessageShortcut" });

    const adapter = registry.findAdapter(TriggerSource.Slack, TriggerType.MessageShortcut);
    if (!adapter) {
      await replyUnavailable(client, userId, channelId);
      return;
    }

    try {
      const trigger = factory.create(adapter, shortcut);
      log("Trigger", "Validated", { Source: "Slack", Type: "MessageShortcut" });

      // Shortcuts share the SAME association logic as mentions: existing
      // active investigations are reused when they match the conversation.
      const result = await dispatcher.dispatch(trigger, { associate: true });

      if (result.kind === "FAILED" || result.kind === "REJECTED") {
        log("Investigation", "DispatchFailed", { kind: result.kind, error: result.error });
        await replyFailure(client, userId, channelId);
        return;
      }

      if (result.kind === "DUPLICATE_IN_PROGRESS") {
        log("Investigation", "DuplicateDelivery", {});
        await postEphemeralSafe(client, {
          channel: channelId,
          user: userId,
          text: "⏳ This request is already being processed. Please wait...",
        });
        return;
      }

      const investigation = result as TriggerDispatchCreated | TriggerDispatchExistingIdempotent;
      const isReused = investigation.kind === "EXISTING_IDEMPOTENT_RESULT";

      log("Investigation", isReused ? "Reused" : "Created", {
        investigation: investigation.investigationId,
        status: investigation.status,
        association: isReused ? "reused" : "created",
      });

      await postEphemeralSafe(client, {
        channel: channelId,
        user: userId,
        text: isReused ? "🔁 Investigation Reused" : "✅ Investigation Created",
        blocks: buildAcquiredBlocks(investigation),
      });
    } catch (error) {
      await replyFailure(client, userId, channelId);
    }
  });
}

// ===========================
//  Shared Pipeline & Responses
// ===========================

/**
 * Dispatches a validated trigger and replies with the outcome.
 * This is the ONLY place handlers reach InvestigationService for creation -
 * via the dispatcher.
 */
async function replyWithDispatchResult(
  dispatcher: TriggerDispatcher,
  trigger: Trigger,
  client: any,
  userId: string,
  channelId: string,
): Promise<void> {
  const result = await dispatcher.dispatch(trigger);

  if (result.kind === "FAILED" || result.kind === "REJECTED") {
    log("Investigation", "DispatchFailed", { kind: result.kind, error: result.error });
    await replyFailure(client, userId, channelId);
    return;
  }

  if (result.kind === "DUPLICATE_IN_PROGRESS") {
    log("Investigation", "DuplicateDelivery", {});
    await postEphemeralSafe(client, {
      channel: channelId,
      user: userId,
      text: "⏳ This request is already being processed. Please wait...",
    });
    return;
  }

  // Successful dispatch - result has investigationId
  const investigation = result as TriggerDispatchCreated | TriggerDispatchExistingIdempotent;
  const isReused = investigation.kind === "EXISTING_IDEMPOTENT_RESULT";

  log("Investigation", isReused ? "Reused" : "Created", {
    investigation: investigation.investigationId,
    status: investigation.status,
  });

  await postEphemeralSafe(client, {
    channel: channelId,
    user: userId,
    text: isReused ? "🔁 Investigation Reused" : "✅ Investigation Created",
    blocks: buildCreatedBlocks(investigation),
  });
}

/**
 * Builds the friendly "Investigation Created" response blocks.
 * Never includes stack traces or internal error details.
 */
function buildCreatedBlocks(result: TriggerDispatchCreated | TriggerDispatchExistingIdempotent): any[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: "✅ *Investigation Created*" },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*ID:*\n${result.investigationId}` },
        { type: "mrkdwn", text: `*Status:*\n${formatStatus(result.status)}` },
        { type: "mrkdwn", text: `*Evidence:*\n0 collected` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          "*Next steps:*\n" +
          "• Use `@RunbookAI` in the incident thread\n" +
          "• Use the message shortcut on the relevant Slack message\n" +
          "• Add GitHub context later",
      },
    },
  ];
}

/**
 * Builds the response blocks for an investigation-acquisition dispatch
 * (mention / shortcut). For a reused investigation it confirms the linked
 * conversation instead of hinting at a fresh card/pin.
 */
function buildAcquiredBlocks(result: TriggerDispatchCreated | TriggerDispatchExistingIdempotent): any[] {
  const isReused = result.kind === "EXISTING_IDEMPOTENT_RESULT";

  if (!isReused) {
    return buildCreatedBlocks(result);
  }

  // For reused investigations, we don't have the association type anymore
  // since we only do thread-level matching. Use a generic message.
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: "🔁 *Investigation Reused*" },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*ID:*\n${result.investigationId}` },
        { type: "mrkdwn", text: `*Status:*\n${formatStatus(result.status)}` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "This investigation is already linked to this thread.",
      },
    },
  ];
}

/**
 * Asks the user to choose when association found multiple existing
 * investigations. We never guess - the user picks the correct one.
 */
async function replyChooseInvestigation(
  client: any,
  channelId: string,
  recipient: string,
  candidates: ReadonlyArray<{ investigationId: string; title: string; status: string }>,
  ephemeral = false,
): Promise<void> {
  const list = candidates
    .map(
      (candidate) =>
        `• \`${candidate.investigationId}\` — ${candidate.title} (${formatStatus(candidate.status)})`,
    )
    .join("\n");

  const firstId = candidates[0]?.investigationId ?? "INV-000";

  const text =
    `I found *${candidates.length} active investigations* in this conversation — ` +
    `which one should this be linked to?\n\n${list}\n\n` +
    `Reply with the one to use (e.g. \`@RunbookAI use ${firstId}\`).`;

  if (ephemeral) {
    await postEphemeralSafe(client, { channel: channelId, user: recipient, text });
    return;
  }
  await postMessageSafe(client, { channel: channelId, thread_ts: recipient, text });
}

/**
 * Builds the friendly "Investigation Resolved" response blocks.
 */
function buildResolvedBlocks(investigation: any): any[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: "✅ *Investigation Resolved*" },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*ID:*\n${investigation.id}` },
        { type: "mrkdwn", text: `*Title:*\n${investigation.title}` },
        { type: "mrkdwn", text: `*Status:*\n${formatStatus(investigation.status)}` },
        { type: "mrkdwn", text: `*Resolved by:*\n<@${investigation.resolvedBy}>` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          "*Next:* runbook generation starts now that the incident is resolved. " +
          "The incident is not archived yet.",
      },
    },
  ];
}

/**
 * Builds the friendly "Investigation Reopened" response blocks.
 */
function buildReopenedBlocks(investigation: any): any[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: "🔓 *Investigation Reopened*" },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*ID:*\n${investigation.id}` },
        { type: "mrkdwn", text: `*Title:*\n${investigation.title}` },
        { type: "mrkdwn", text: `*Status:*\n${formatStatus(investigation.status)}` },
        { type: "mrkdwn", text: `*Reopened by:*\n<@${investigation.reopenedBy}>` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          "The investigation resumed evidence collection. It can be resolved again when the incident is truly over.",
      },
    },
  ];
}

async function replyHelp(client: any, userId: string, channelId: string, threadTs: string): Promise<void> {
  await postEphemeralSafe(client, {
    channel: channelId,
    user: userId,
    thread_ts: threadTs,
    text: "RunbookAI — Incident Investigation Assistant",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*RunbookAI* is your incident investigation assistant.\n\n" +
            "*Investigate an incident*\n" +
            "• `/investigate <issue>` — start a clean investigation\n" +
            "• `@RunbookAI investigate <issue>` — start one from the current discussion\n" +
            "• Message shortcut *\"Investigate with RunbookAI\"* — on any Slack message\n\n" +
            "*Ask questions*\n" +
            "• `@RunbookAI summarize this thread`\n" +
            "• `@RunbookAI what caused this?`\n" +
            "• `@RunbookAI is it resolved yet?`\n\n" +
            "*Resolve / Reopen*\n" +
            "• `@RunbookAI resolve this investigation` — marks the incident resolved; " +
            "runbook generation follows\n" +
            "• `@RunbookAI reopen this investigation` — reopens a resolved incident\n\n" +
            "*Help*\n" +
            "• `@RunbookAI help` — show this message",
        },
      },
    ],
  });
}

async function replyClarification(
  client: any,
  userId: string,
  channelId: string,
  threadTs: string,
): Promise<void> {
  await postEphemeralSafe(client, {
    channel: channelId,
    user: userId,
    thread_ts: threadTs,
    text:
      "I'm not sure what you'd like me to do. Did you want to:\n" +
      "• `@RunbookAI investigate <issue>` — start an investigation\n" +
      "• `@RunbookAI summarize this thread` or `@RunbookAI is it resolved yet?` — check status / ask a question\n" +
      "• `@RunbookAI resolve this investigation` — mark it resolved\n" +
      "• `@RunbookAI reopen this investigation` — reopen a resolved one\n\n" +
      "Nothing was changed.",
  });
}

async function replyUnavailable(client: any, userId: string, channelId: string): Promise<void> {
  await postEphemeralSafe(client, {
    channel: channelId,
    user: userId,
    text: "❌ Trigger adapter not configured. Please contact an administrator.",
  });
}

async function replyFailure(client: any, userId: string, channelId: string): Promise<void> {
  await postEphemeralSafe(client, {
    channel: channelId,
    user: userId,
    text: "❌ Something went wrong. Please try again.",
  });
}

// ===========================
//  Structured Logging
// ===========================

/**
 * Best-effort Slack replies. Domain state is always correct by reply time,
 * so a failed reply must never throw: log the Slack error code (e.g.
 * not_in_channel, channel_not_found) and swallow. This is what makes
 * "nothing appeared in Slack" diagnosable from backend logs alone.
 */
async function postEphemeralSafe(client: any, args: Record<string, unknown>): Promise<void> {
  try {
    await client.chat.postEphemeral(args);
  } catch (error) {
    log("Slack", "ReplyFailed", { Reason: slackErrorCode(error) });
  }
}

async function postMessageSafe(client: any, args: Record<string, unknown>): Promise<void> {
  try {
    await client.chat.postMessage(args);
  } catch (error) {
    log("Slack", "ReplyFailed", { Reason: slackErrorCode(error) });
  }
}

function slackErrorCode(error: unknown): string {
  const data = (error as { data?: { error?: unknown } })?.data;
  if (data && typeof data.error === "string") return data.error;
  return error instanceof Error ? error.message : "unknown";
}

/**
 * Structured log: [<Section>] <Step> | Key=Value
 * Never logs payloads, tokens, response URLs, or headers.
 */
function log(section: string, step: string, fields: Record<string, string | undefined>): void {
  const detail = Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  console.log(`[${section}] ${step}${detail ? ` | ${detail}` : ""}`);
}
