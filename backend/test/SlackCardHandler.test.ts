import { describe, it, expect, beforeEach, vi } from "vitest";
import { SlackCardHandler } from "../handlers/SlackCardHandler.js";
import { SlackIncidentCardService } from "../services/SlackIncidentCardService.js";
import { InvestigationStatus } from "../domains/investigation/InvestigationStatus.js";
import type { IDomainEvent } from "../domains/investigation/interfaces.js";
import type { Investigation } from "../domains/investigation/Investigation.js";
import type { InvestigationService } from "../domains/investigation/InvestigationService.js";

function createMockInvestigation(metadata: Record<string, unknown> = {}): Investigation {
  return {
    id: "inv-1",
    title: "Checkout API failures",
    metadata,
  } as unknown as Investigation;
}

function createMockInvestigationService(investigation: Investigation): InvestigationService {
  return {
    getInvestigation: vi.fn(async () => investigation),
  } as unknown as InvestigationService;
}

function createMockClient() {
  return {
    chat: {
      postMessage: vi.fn(async () => ({ ts: "123.456" })),
      update: vi.fn(async () => ({})),
    },
    pins: {
      add: vi.fn(async () => ({})),
      remove: vi.fn(async () => ({})),
    },
  };
}

function createResolvedEvent(investigationId = "inv-1"): IDomainEvent {
  return {
    eventId: "event-1",
    eventType: "InvestigationResolved",
    occurredAt: new Date(),
    investigationId,
    payload: { resolvedBy: "U12345" },
  };
}

function createRunbookAttachedEvent(investigationId = "inv-1"): IDomainEvent {
  return {
    eventId: "event-2",
    eventType: "RunbookAttached",
    occurredAt: new Date(),
    investigationId,
    payload: { runbookId: "rb-1" },
  };
}

describe("SlackCardHandler - incident card lifecycle", () => {
  let client: ReturnType<typeof createMockClient>;
  let provider: { forTeam: (teamId: string) => Promise<unknown> };

  beforeEach(() => {
    client = createMockClient();
    provider = { forTeam: async () => client };
  });

  it("updates the card to Resolved when the investigation is resolved", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation) as any,
    );

    await handler.handle(createResolvedEvent());

    expect(client.chat.update).toHaveBeenCalledTimes(1);
    const args = (client.chat.update as any).mock.calls[0][0];
    expect(args.channel).toBe("C12345");
    expect(args.ts).toBe("123.456");
    expect(JSON.stringify(args.blocks)).toContain("Resolved");
  });

  it("unpins the card only after the runbook is attached (post-resolution)", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation) as any,
    );

    await handler.handle(createRunbookAttachedEvent());

    expect(client.pins.remove).toHaveBeenCalledWith({
      channel: "C12345",
      timestamp: "123.456",
    });
  });

  it("does NOT unpin on resolution - only after the runbook is published", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation) as any,
    );

    await handler.handle(createResolvedEvent());

    expect(client.pins.remove).not.toHaveBeenCalled();
  });

  it("does nothing for investigations without a card (slash-command created)", async () => {
    const investigation = createMockInvestigation({});
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation) as any,
    );

    await handler.handle(createResolvedEvent());
    await handler.handle(createRunbookAttachedEvent());

    expect(client.chat.update).not.toHaveBeenCalled();
    expect(client.pins.remove).not.toHaveBeenCalled();
  });

  it("ignores unrelated domain events", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation) as any,
    );

    await handler.handle({
      eventId: "event-3",
      eventType: "InvestigationCreated",
      occurredAt: new Date(),
      investigationId: "inv-1",
      payload: {},
    });

    expect(client.chat.update).not.toHaveBeenCalled();
    expect(client.pins.remove).not.toHaveBeenCalled();
  });

  it("surfaces a failed external call so the durable event is retried, then succeeds", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation),
    );
    const event = createResolvedEvent();

    // Crash point: the Slack call dies before it completes. The handler must
    // not swallow this, otherwise the relay would acknowledge a side effect
    // that never happened.
    (client.chat.update as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("slack unavailable"),
    );
    await expect(handler.handle(event)).rejects.toThrow("slack unavailable");
    expect(client.chat.update).toHaveBeenCalledTimes(1);

    // Redelivery of the same durable event runs the side effect again.
    await handler.handle(event);
    expect(client.chat.update).toHaveBeenCalledTimes(2);

    const calls = (client.chat.update as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![0]).toEqual(calls[1]![0]);
    expect(calls[1]![0]).toMatchObject({ channel: "C12345", ts: "123.456" });
  });

  it("redelivery after a restart hits the same provider target with identical content", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const event = createResolvedEvent();

    // Two independent handler instances model a process restart: the in-memory
    // dedupe set is empty, so provider idempotency is what keeps Slack correct.
    await new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation),
    ).handle(event);
    await new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation),
    ).handle(event);

    const calls = (client.chat.update as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toEqual(calls[1]![0]);
  });

  it("treats an already-removed pin as success on redelivery", async () => {
    const investigation = createMockInvestigation({
      slackChannelId: "C12345", teamId: "T1",
      slackCardTs: "123.456",
    });
    const handler = new SlackCardHandler(
      provider,
      createMockInvestigationService(investigation),
    );

    (client.pins.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("not_pinned"),
    );

    await expect(handler.handle(createRunbookAttachedEvent())).resolves.toBeUndefined();
    expect(client.pins.remove).toHaveBeenCalledTimes(1);
  });
});

describe("SlackIncidentCardService", () => {
  let client: ReturnType<typeof createMockClient>;
  let cardService: SlackIncidentCardService;

  beforeEach(() => {
    client = createMockClient();
    cardService = new SlackIncidentCardService(client);
  });

  it("posts a card with thread context and pins it when requested", async () => {
    const ts = await cardService.postInvestigationCard({
      channelId: "C12345",
      threadTs: "222.222",
      title: "Checkout API failures",
      investigationId: "inv-1",
      status: InvestigationStatus.Draft,
      pin: true,
    });

    expect(ts).toBe("123.456");
    const postArgs = (client.chat.postMessage as any).mock.calls[0][0];
    expect(postArgs.thread_ts).toBe("222.222");
    expect(JSON.stringify(postArgs.blocks)).toContain("Investigation Card");
    expect(client.pins.add).toHaveBeenCalledWith({
      channel: "C12345",
      timestamp: "123.456",
    });
  });

  it("does not pin when pin is not requested", async () => {
    await cardService.postInvestigationCard({
      channelId: "C12345",
      title: "Checkout API failures",
      investigationId: "inv-1",
      status: InvestigationStatus.Draft,
      pin: false,
    });

    expect(client.pins.add).not.toHaveBeenCalled();
  });

  it("unpins the card by channel and timestamp", async () => {
    await cardService.unpinInvestigationCard("C12345", "123.456");

    expect(client.pins.remove).toHaveBeenCalledWith({
      channel: "C12345",
      timestamp: "123.456",
    });
  });
});
