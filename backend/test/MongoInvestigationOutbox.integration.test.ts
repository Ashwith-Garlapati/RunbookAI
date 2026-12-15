/**
 * Item 3 integration tests: atomic pendingEvents outbox + leased relay + event-driven timeline.
 *
 * Real local Mongo replica set (MONGODB_TEST_URI). No skips when URI is provided.
 */
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import type { IDomainEvent, IEventBus } from "../domains/investigation/interfaces.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { InvestigationOutboxRelay } from "../infrastructure/InvestigationOutboxRelay.js";
import {
  MongoInvestigationRepository,
  pendingEventToDomain,
} from "../infrastructure/MongoInvestigationRepository.js";
import { MongoTimelineRepository } from "../infrastructure/MongoTimelineRepository.js";
import { TimelineHandler } from "../handlers/TimelineHandler.js";
import { InvestigationModel } from "../models/Investigation.model.js";
import { TimelineEventModel } from "../models/InvestigationTimeline.model.js";

const uri = process.env.MONGODB_TEST_URI;

function testTrigger(): Trigger {
  return Trigger.create({
    source: TriggerSource.Slack,
    type: TriggerType.Mention,
    actor: "U-item3",
  });
}

function newInvestigation(title: string): Investigation {
  return Investigation.create({
    title,
    description: "atomic outbox test",
    severity: "high",
    trigger: testTrigger(),
    createdBy: "U-item3",
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.skipIf(!uri)("Item 3 atomic pendingEvents outbox (integration)", () => {
  const repo = new MongoInvestigationRepository();
  let timelineRepo: MongoTimelineRepository;
  let timelineService: TimelineService;

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `item3_outbox_${Date.now().toString().slice(-6)}` });
    await InvestigationModel.ensureIndexes();
    await TimelineEventModel.init();
  });

  beforeEach(async () => {
    await InvestigationModel.deleteMany({});
    await TimelineEventModel.deleteMany({});
    timelineRepo = new MongoTimelineRepository();
    timelineService = new TimelineService(timelineRepo);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  async function createPersisted(title: string): Promise<Investigation> {
    const investigation = newInvestigation(title);
    await repo.create(investigation);
    // Isolate the mutation under test from the creation event.
    await InvestigationModel.updateOne({ _id: investigation.id }, { $set: { pendingEvents: [] } });
    return investigation;
  }

  it("1. writes state and pendingEvents in ONE findOneAndUpdate, and removes the event after fast-path delivery", async () => {
    const inv = await createPersisted("atomic-store");

    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    const service = new InvestigationService(repo, bus, timelineService);

    const pendingDuringPublish = new Set<string>();
    bus.subscribe("*", {
      async handle(): Promise<void> {
        const doc = await InvestigationModel.findById(inv.id).lean();
        for (const event of doc?.pendingEvents ?? []) pendingDuringPublish.add(event.eventId);
      },
    });

    const originalFindOneAndUpdate = InvestigationModel.findOneAndUpdate.bind(InvestigationModel);
    const capturedUpdates: Record<string, unknown>[] = [];
    const findSpy = vi
      .spyOn(InvestigationModel, "findOneAndUpdate")
      .mockImplementation(((...args: Parameters<typeof InvestigationModel.findOneAndUpdate>) => {
        capturedUpdates.push(args[1] as Record<string, unknown>);
        return originalFindOneAndUpdate(...args);
      }) as typeof InvestigationModel.findOneAndUpdate);

    const originalUpdateOne = InvestigationModel.updateOne.bind(InvestigationModel);
    let separatePendingPush = 0;
    const updateSpy = vi
      .spyOn(InvestigationModel, "updateOne")
      .mockImplementation(((filter: unknown, update: unknown, ...rest: unknown[]) => {
        const record = update as Record<string, unknown>;
        const push = record.$push as Record<string, unknown> | undefined;
        if (push && Object.prototype.hasOwnProperty.call(push, "pendingEvents")) {
          separatePendingPush += 1;
        }
        return (originalUpdateOne as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as typeof InvestigationModel.updateOne);

    try {
      const started = await service.startInvestigation(inv.id, "U-starter");
      expect(started.status).toBe("collecting_evidence");
    } finally {
      findSpy.mockRestore();
      updateSpy.mockRestore();
    }

    expect(separatePendingPush).toBe(0);

    const atomicWrites = capturedUpdates.filter((update) => {
      const push = update.$push as Record<string, unknown> | undefined;
      return Boolean(update.$set) && Boolean(push) && Object.prototype.hasOwnProperty.call(push, "pendingEvents");
    });
    expect(atomicWrites).toHaveLength(1);

    const push = atomicWrites[0]!.$push as { pendingEvents: { $each: Array<Record<string, unknown>> } };
    const set = atomicWrites[0]!.$set as Record<string, unknown>;
    expect(set.version).toBe(2);
    // beginEvidenceCollection emits StatusChanged (index 0) and InvestigationStarted (index 1)
    expect(push.pendingEvents.$each).toHaveLength(2);
    const statusEvent = push.pendingEvents.$each.find((event) => event.eventType === "StatusChanged");
    expect(statusEvent).toBeDefined();
    expect(statusEvent!.eventId).toBe(`${inv.id}:2:0`);
    expect(statusEvent!.index).toBe(0);

    // The durable row existed while the handler was publishing...
    expect(pendingDuringPublish.has(`${inv.id}:2:0`)).toBe(true);

    // ...and the fast path removed it after successful delivery.
    const after = await InvestigationModel.findById(inv.id).lean();
    expect(after?.pendingEvents ?? []).toEqual([]);
    const rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);
  });

  it("2. a failing subscriber does not reject the service call and leaves the event for exactly-once relay delivery", async () => {
    const inv = await createPersisted("fast-path-fail");

    const failingBus = new InProcessEventBus({ throwOnHandlerError: true });
    failingBus.subscribe("*", {
      async handle(): Promise<void> {
        throw new Error("handler boom");
      },
    });
    const failingService = new InvestigationService(repo, failingBus, timelineService);

    const started = await failingService.startInvestigation(inv.id, "U-starter");
    expect(started.status).toBe("collecting_evidence");

    const mid = await InvestigationModel.findById(inv.id).lean();
    const pending = (mid?.pendingEvents ?? []).filter((event) => event.eventType === "StatusChanged");
    expect(pending).toHaveLength(1);

    const relayBus = new InProcessEventBus({ throwOnHandlerError: true });
    const relayDeliveries: string[] = [];
    relayBus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        relayDeliveries.push(event.eventId);
        await new TimelineHandler(timelineService).handle(event);
      },
    });
    const relay = new InvestigationOutboxRelay(relayBus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });
    await relay.tick();

    // StatusChanged and InvestigationStarted were both durable and each delivered once.
    expect(relayDeliveries.filter((id) => id === `${inv.id}:2:0`)).toHaveLength(1);
    expect(relayDeliveries.filter((id) => id === `${inv.id}:2:1`)).toHaveLength(1);
    const after = await InvestigationModel.findById(inv.id).lean();
    expect((after?.pendingEvents ?? []).filter((event) => event.eventType === "StatusChanged")).toHaveLength(0);
    const rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);
  });

  it("3. a crash between the aggregate write and the timeline write is repaired by the relay exactly once", async () => {
    const inv = await createPersisted("crash-timeline");
    await TimelineEventModel.deleteMany({ investigationId: inv.id });

    // Simulate the crash: persist state + pending event, but write no timeline and publish nothing.
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.beginEvidenceCollection("U-starter");
    await repo.update(loaded!);

    const mid = await InvestigationModel.findById(inv.id).lean();
    expect(mid?.status).toBe("collecting_evidence");
    expect(
      (mid?.pendingEvents ?? []).some(
        (event) => event.eventType === "StatusChanged" && event.version === 2,
      ),
    ).toBe(true);
    expect(
      await TimelineEventModel.countDocuments({
        investigationId: inv.id,
        type: TimelineEventType.StatusChanged,
      }),
    ).toBe(0);

    const relayBus = new InProcessEventBus({ throwOnHandlerError: true });
    relayBus.subscribe("*", new TimelineHandler(timelineService));
    const relay = new InvestigationOutboxRelay(relayBus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });

    await relay.tick();
    let rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);

    await relay.tick();
    rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);
  });

  it("4. two relay instances ticking concurrently deliver each event exactly once", async () => {
    const inv = await createPersisted("two-relays");
    await TimelineEventModel.deleteMany({ investigationId: inv.id });

    // Five distinct mutations -> five durable pending events.
    for (let i = 0; i < 5; i++) {
      const loaded = await repo.findById(inv.id);
      expect(loaded).not.toBeNull();
      loaded!.updateMetadata(`k${i}`, i);
      await repo.update(loaded!);
    }
    const mid = await InvestigationModel.findById(inv.id).lean();
    expect((mid?.pendingEvents ?? []).length).toBe(5);

    const delivered: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        await sleep(100); // widen the overlap window
        delivered.push(event.eventId);
        await new TimelineHandler(timelineService).handle(event);
      },
    });

    const relayA = new InvestigationOutboxRelay(bus, repo, { leaseMs: 5000, batchSize: 10, graceMs: 0 });
    const relayB = new InvestigationOutboxRelay(bus, repo, { leaseMs: 5000, batchSize: 10, graceMs: 0 });

    await Promise.all([relayA.tick(), relayB.tick()]);
    await relayA.tick();
    await relayB.tick();

    expect(delivered).toHaveLength(5);
    expect(new Set(delivered).size).toBe(5);

    const after = await InvestigationModel.findById(inv.id).lean();
    expect(after?.pendingEvents ?? []).toEqual([]);

    const rows = await TimelineEventModel.find({ investigationId: inv.id }).lean();
    const ids = rows.map((row) => String(row._id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("5. a permanently failing event is moved to deadLetteredEvents after maxAttempts, never dropped", async () => {
    const inv = await createPersisted("dead-letter");
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.updateMetadata("will-fail", true);
    await repo.update(loaded!);

    const before = await InvestigationModel.findById(inv.id).lean();
    const pending = (before?.pendingEvents ?? [])[0];
    expect(pending).toBeDefined();

    let attempts = 0;
    const failingBus: IEventBus = {
      async publish(): Promise<void> {
        attempts += 1;
        throw new Error("permanent-boom");
      },
      subscribe(): void {},
      unsubscribe(): void {},
    };
    const relay = new InvestigationOutboxRelay(failingBus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      maxAttempts: 2,
      graceMs: 0,
    });

    await relay.tick();
    let doc = await InvestigationModel.findById(inv.id).lean();
    expect((doc?.pendingEvents ?? []).some((event) => event.eventId === pending!.eventId)).toBe(true);
    expect(doc?.deadLetteredEvents ?? []).toEqual([]);

    await relay.tick();
    doc = await InvestigationModel.findById(inv.id).lean();
    const stillPending = (doc?.pendingEvents ?? []).filter((event) => event.eventId === pending!.eventId);
    const dead = (doc?.deadLetteredEvents ?? []).filter((event) => event.eventId === pending!.eventId);
    expect(stillPending).toHaveLength(0);
    expect(dead).toHaveLength(1);
    expect(dead[0]?.lastError).toContain("permanent-boom");
    expect(dead[0]?.eventType).toBe(pending!.eventType);
    expect(doc?.pendingEvents ?? []).toEqual([]);
    expect(attempts).toBe(2);

    const visible = await repo.findDeadLetteredEvents(inv.id);
    const visibleEvent = visible.find((event) => event.eventId === pending!.eventId);
    expect(visibleEvent).toBeDefined();
    expect(visibleEvent?.lastError).toContain("permanent-boom");
    expect(visibleEvent?.attempts).toBe(2);
  });

  it("6. duplicate delivery of the same event produces one timeline row and other subscribers still run", async () => {
    const inv = await createPersisted("dup-delivery");
    await TimelineEventModel.deleteMany({ investigationId: inv.id });

    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    let statusDeliveries = 0;
    let publishedStatusEvent: IDomainEvent | undefined;
    bus.subscribe("*", new TimelineHandler(timelineService));
    bus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        if (event.eventType === "StatusChanged") {
          statusDeliveries += 1;
          publishedStatusEvent = event;
        }
      },
    });

    const service = new InvestigationService(repo, bus, timelineService);
    await service.startInvestigation(inv.id, "U-starter");
    expect(publishedStatusEvent).toBeDefined();
    expect(statusDeliveries).toBe(1);

    let rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);

    await bus.publish(publishedStatusEvent!);
    await bus.publish(publishedStatusEvent!);

    rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);
    expect(statusDeliveries).toBe(3);
  });

  it("7. a fresh event is protected by the grace period, then claimed once the clock passes it", async () => {
    const inv = await createPersisted("grace-test");

    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.beginEvidenceCollection("U-starter");

    let now = Date.now();
    await repo.update(loaded!); // enqueuedAt is ~now

    const delivered: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        delivered.push(event.eventId);
      },
    });
    const relay = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 5000,
      clock: () => now,
    });

    await relay.tick();
    expect(delivered).toEqual([]);
    let doc = await InvestigationModel.findById(inv.id).lean();
    expect((doc?.pendingEvents ?? []).some((event) => event.eventType === "StatusChanged")).toBe(true);

    now += 6000;
    await relay.tick();
    expect(delivered.filter((id) => id === `${inv.id}:2:0`)).toHaveLength(1);
    doc = await InvestigationModel.findById(inv.id).lean();
    expect((doc?.pendingEvents ?? []).some((event) => event.eventType === "StatusChanged")).toBe(false);
  });

  it("8. a relay crash after lease acquisition defers delivery until the lease expires", async () => {
    const inv = await createPersisted("lease-crash");
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.updateMetadata("lease", true);
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const event = (doc?.pendingEvents ?? [])[0];
    expect(event).toBeDefined();

    const t0 = Date.now();
    // Relay A claims the document, then crashes without releasing the lease.
    const firstClaim = await repo.claimPendingEvents(10, 5000, 0, new Date(t0));
    expect(firstClaim.claimed.map((item) => item.event.eventId)).toContain(event!.eventId);

    // Relay B cannot claim while the lease is still live.
    const earlyClaim = await repo.claimPendingEvents(10, 5000, 0, new Date(t0 + 1000));
    expect(earlyClaim.claimed.some((item) => item.event.eventId === event!.eventId)).toBe(false);

    const delivered: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(domainEvent: IDomainEvent): Promise<void> {
        delivered.push(domainEvent.eventId);
      },
    });
    const relay = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
      clock: () => t0 + 6000,
    });

    await relay.tick();

    expect(delivered.filter((id) => id === event!.eventId)).toHaveLength(1);
    const after = await InvestigationModel.findById(inv.id).lean();
    expect((after?.pendingEvents ?? []).some((item) => item.eventId === event!.eventId)).toBe(false);
  });

  it("9. a crash after acknowledgement never redelivers the acknowledged event", async () => {
    const inv = await createPersisted("ack-crash");
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.updateMetadata("acked", true);
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const event = (doc?.pendingEvents ?? [])[0];
    expect(event).toBeDefined();

    // Delivery succeeded and the ack removed the id before the process died.
    await repo.removePendingEvents(inv.id, [event!.eventId]);
    expect(
      ((await InvestigationModel.findById(inv.id).lean())?.pendingEvents ?? []).some(
        (item) => item.eventId === event!.eventId,
      ),
    ).toBe(false);

    const delivered: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(domainEvent: IDomainEvent): Promise<void> {
        delivered.push(domainEvent.eventId);
      },
    });
    const relay = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });

    await relay.tick();

    expect(delivered).toEqual([]);
    expect(await repo.findDeadLetteredEvents(inv.id)).toEqual([]);
  });

  it("10. a crash after publishing but before the ack redelivers at-least-once, and the durable handler stays single-row", async () => {
    const inv = await createPersisted("publish-crash");
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.updateMetadata("publish-crash", true);
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const event = (doc?.pendingEvents ?? [])[0];
    expect(event).toBeDefined();

    const deliveries: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(domainEvent: IDomainEvent): Promise<void> {
        deliveries.push(domainEvent.eventId);
        await new TimelineHandler(timelineService).handle(domainEvent);
      },
    });

    // Relay A publishes, then the process dies before the acknowledgement:
    // fail the ack once so the event is still pending afterwards.
    const relayA = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });
    const ackSpy = vi
      .spyOn(repo, "removePendingEvents")
      .mockRejectedValueOnce(new Error("crash before ack"));
    await relayA.tick();
    ackSpy.mockRestore();

    expect(deliveries.filter((id) => id === event!.eventId)).toHaveLength(1);
    expect(
      ((await InvestigationModel.findById(inv.id).lean())?.pendingEvents ?? []).some(
        (item) => item.eventId === event!.eventId,
      ),
    ).toBe(true);

    // A fresh relay process redelivers the same durable event.
    const relayB = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });
    await relayB.tick();

    expect(deliveries.filter((id) => id === event!.eventId)).toHaveLength(2);
    const rows = await TimelineEventModel.find({ investigationId: inv.id }).lean();
    const matching = rows.filter((row) => String(row._id).includes(":"));
    expect(new Set(matching.map((row) => String(row._id))).size).toBe(matching.length);
    expect(
      ((await InvestigationModel.findById(inv.id).lean())?.pendingEvents ?? []).some(
        (item) => item.eventId === event!.eventId,
      ),
    ).toBe(false);
  });

  it("11. a restart with a fresh handler instance is idempotent (durable consumer record, not in-memory)", async () => {
    const inv = await createPersisted("restart-idempotency");
    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.beginEvidenceCollection("U-starter");
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const event = (doc?.pendingEvents ?? []).find(
      (item) => item.eventType === "StatusChanged",
    );
    expect(event).toBeDefined();

    // Two independent handler instances model a process restart: no shared
    // in-memory dedupe state exists, only the durable timeline identity.
    const domainEvent = pendingEventToDomain(event!);
    await new TimelineHandler(timelineService).handle(domainEvent);
    await new TimelineHandler(timelineService).handle(domainEvent);

    const rows = await TimelineEventModel.find({ investigationId: inv.id }).lean();
    expect(rows).toHaveLength(1);
  });

  it("12. a conversation-created event survives a crash between the insert and the publish", async () => {
    const identity = {
      conversationKey: "conversation-crash-key",
      teamId: "T-conversation-crash",
      channelId: "C-conversation-crash",
      rootMessageTs: "1712345678.000900",
    };
    const investigation = Investigation.create({
      title: "conversation crash",
      description: "the creation event must outlive a crash",
      severity: "high",
      trigger: testTrigger(),
      createdBy: "U-item3",
      metadata: {
        teamId: identity.teamId,
        channelId: identity.channelId,
        rootMessageTs: identity.rootMessageTs,
        conversationKey: identity.conversationKey,
      },
    });

    const created = await repo.createOrFindByConversation(investigation, identity);
    expect(created.created).toBe(true);
    expect(created.investigation.id).toBe(investigation.id);

    // Simulated crash: the insert committed, but nothing was published and no
    // timeline row was written.
    expect(
      await TimelineEventModel.countDocuments({ investigationId: investigation.id }),
    ).toBe(0);

    const mid = await InvestigationModel.findById(investigation.id).lean();
    const creationEvent = (mid?.pendingEvents ?? []).find(
      (event) => event.eventType === "InvestigationCreated",
    );
    expect(creationEvent).toBeDefined();
    expect(creationEvent!.eventId).toBe(`${investigation.id}:1:0`);

    // Recovery: the relay republishes the durable creation event, so it is not
    // lost just because the conversation create path never reached publish.
    const delivered: string[] = [];
    const bus = new InProcessEventBus({ throwOnHandlerError: true });
    bus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        delivered.push(event.eventId);
        await new TimelineHandler(timelineService).handle(event);
      },
    });
    const relay = new InvestigationOutboxRelay(bus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });
    await relay.tick();

    expect(delivered).toContain(creationEvent!.eventId);
    const rows = await TimelineEventModel.find({
      investigationId: investigation.id,
      type: TimelineEventType.InvestigationCreated,
    }).lean();
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!._id)).toBe(`${investigation.id}:investigation-created`);
    expect(
      (await InvestigationModel.findById(investigation.id).lean())?.pendingEvents ?? [],
    ).toEqual([]);
  });

  it("13. an earlier event whose subscriber fails does not block later events; the failed event converges later (no strict ordering)", async () => {
    const inv = await createPersisted("ordering");

    // The handler fails ONLY for the earlier event kind (StatusChanged) and
    // records the exact delivery order of everything else.
    const deliveries: string[] = [];
    const partialBus = new InProcessEventBus({ throwOnHandlerError: true });
    partialBus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        if (event.eventType === "StatusChanged") {
          throw new Error("StatusChanged handler boom");
        }
        deliveries.push(event.eventId);
        await new TimelineHandler(timelineService).handle(event);
      },
    });
    const service = new InvestigationService(repo, partialBus, timelineService);

    // Earlier event: StatusChanged (index 0 of the version bump). Its handler
    // fails, so it must stay durable in pendingEvents...
    const started = await service.startInvestigation(inv.id, "U-starter");
    expect(started.status).toBe("collecting_evidence");

    // ...while the LATER event of the same batch (InvestigationStarted,
    // index 1) is still delivered: a failed subscriber must not block the
    // rest of the batch (no head-of-line blocking on the fast path).
    expect(deliveries).toEqual([`${inv.id}:2:1`]);
    let mid = await InvestigationModel.findById(inv.id).lean();
    const pendingIds = (mid?.pendingEvents ?? []).map((event) => event.eventId);
    expect(pendingIds).toEqual([`${inv.id}:2:0`]);

    // A subsequent mutation emits a later event (EvidenceAdded, v3) that also
    // goes through the fast path while the earlier event is still pending.
    const withEvidence = await service.attachEvidence(inv.id, "ev-ordering-1");
    expect(withEvidence.version).toBe(3);
    expect(deliveries).toEqual([`${inv.id}:2:1`, `${inv.id}:3:0`]);

    mid = await InvestigationModel.findById(inv.id).lean();
    expect((mid?.pendingEvents ?? []).map((event) => event.eventId)).toEqual([`${inv.id}:2:0`]);

    // Observed delivery order: the EARLIER event (2:0) arrives LAST, after the
    // later events. This is deliberate evidence that the system does NOT
    // guarantee strict event ordering; the guarantee is at-least-once
    // delivery, no head-of-line blocking, and exactly-one timeline row per
    // event via the durable identity.
    const relayBus = new InProcessEventBus({ throwOnHandlerError: true });
    relayBus.subscribe("*", {
      async handle(event: IDomainEvent): Promise<void> {
        deliveries.push(event.eventId);
        await new TimelineHandler(timelineService).handle(event);
      },
    });
    const relay = new InvestigationOutboxRelay(relayBus, repo, {
      leaseMs: 5000,
      batchSize: 10,
      graceMs: 0,
    });
    await relay.tick();

    expect(deliveries).toEqual([`${inv.id}:2:1`, `${inv.id}:3:0`, `${inv.id}:2:0`]);

    // Convergence: nothing is pending, nothing dead-lettered, and each event
    // produced exactly one timeline row.
    const after = await InvestigationModel.findById(inv.id).lean();
    expect(after?.pendingEvents ?? []).toEqual([]);
    expect(after?.deadLetteredEvents ?? []).toEqual([]);

    const statusRows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(statusRows.map((row) => String(row._id))).toEqual([`${inv.id}:status:v2`]);

    const evidenceRows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.EvidenceAdded,
    }).lean();
    expect(evidenceRows.map((row) => String(row._id))).toEqual([`${inv.id}:evidence:v3`]);
  });
});
