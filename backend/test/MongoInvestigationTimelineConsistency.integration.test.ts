/**
 * Item 3 integration tests: timeline identity consistency between the service
 * fast path and TimelineHandler relay delivery.
 *
 * (a) both paths produce IDENTICAL _id/type/description/metadata for the same event
 * (b) two same-kind events in one version bump produce two distinct rows
 * (c) duplicate delivery produces exactly one row per event
 */
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { timelineIdentityForKind } from "../domains/investigation/timelineIdentity.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import type { IDomainEvent, IEventBus } from "../domains/investigation/interfaces.js";
import { MongoInvestigationRepository } from "../infrastructure/MongoInvestigationRepository.js";
import { MongoTimelineRepository } from "../infrastructure/MongoTimelineRepository.js";
import { TimelineHandler } from "../handlers/TimelineHandler.js";
import { InvestigationModel } from "../models/Investigation.model.js";
import { TimelineEventModel } from "../models/InvestigationTimeline.model.js";

const uri = process.env.MONGODB_TEST_URI;

function testTrigger(): Trigger {
  return Trigger.create({
    source: TriggerSource.Slack,
    type: TriggerType.Mention,
    actor: "U-timeline-test",
  });
}

interface TimelineRowShape {
  _id: string;
  type: string;
  description: string;
  metadata: Record<string, unknown>;
}

describe.skipIf(!uri)("Timeline identity consistency (integration)", () => {
  const repo = new MongoInvestigationRepository();
  let timelineRepo: MongoTimelineRepository;
  let timelineService: TimelineService;

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `item3_timeline_${Date.now().toString().slice(-6)}` });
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

  function shape(row: TimelineRowShape): TimelineRowShape {
    return {
      _id: String(row._id),
      type: row.type,
      description: row.description,
      metadata: row.metadata,
    };
  }

  async function rowFor(investigationId: string, timelineId: string): Promise<TimelineRowShape | null> {
    const row = await TimelineEventModel.findById(timelineId).lean();
    return row ? shape(row as TimelineRowShape) : null;
  }

  it("(a) service path and TimelineHandler write identical rows for creation, status, evidence, finding, report and resolve", async () => {
    // Capture every event without letting TimelineHandler write any row: the
    // service fast path is the ONLY writer in this phase.
    const captured: IDomainEvent[] = [];
    const capturingBus: IEventBus = {
      subscribe(): void {},
      unsubscribe(): void {},
      async publish(event: IDomainEvent): Promise<void> {
        captured.push(event);
      },
    };
    const service = new InvestigationService(repo, capturingBus, timelineService);

    const inv = await service.createInvestigation({
      title: "consistency",
      description: "service vs handler",
      severity: "high",
      trigger: testTrigger(),
      createdBy: "U-timeline-test",
    });
    const started = await service.startInvestigation(inv.id, "U-starter");
    const evidence = await service.attachEvidence(inv.id, "ev-1");
    const withFinding = await service.addFinding(inv.id, {
      title: "Checkout latency spike",
      summary: "p99 above threshold",
      confidence: 0.87,
      reasoning: "latency correlated with deploy",
      recommendation: "roll back",
    });
    const withReport = await service.generateReport(inv.id, {
      summary: "checkout degraded",
      recommendations: ["roll back"],
    });
    const resolved = await service.resolveInvestigation(inv.id, "U-resolver");

    const creationEvent = captured.find((event) => event.eventType === "InvestigationCreated");
    const statusEvent = captured.find((event) => event.eventType === "StatusChanged");
    const evidenceEvent = captured.find((event) => event.eventType === "EvidenceAdded");
    const findingEvent = captured.find((event) => event.eventType === "FindingAdded");
    const reportEvent = captured.find((event) => event.eventType === "ReportGenerated");
    const resolvedEvent = captured.find((event) => event.eventType === "InvestigationResolved");
    expect(creationEvent).toBeDefined();
    expect(statusEvent).toBeDefined();
    expect(evidenceEvent).toBeDefined();
    expect(findingEvent).toBeDefined();
    expect(reportEvent).toBeDefined();
    expect(resolvedEvent).toBeDefined();

    const serviceRows = {
      creation: await rowFor(inv.id, `${inv.id}:investigation-created`),
      status: await rowFor(inv.id, `${inv.id}:status:v${started.version}`),
      evidence: await rowFor(inv.id, `${inv.id}:evidence:v${evidence.version}`),
      finding: await rowFor(inv.id, `${inv.id}:finding:v${withFinding.investigation.version}`),
      report: await rowFor(inv.id, `${inv.id}:report:v${withReport.investigation.version}`),
      resolved: await rowFor(inv.id, `${inv.id}:resolved:v${resolved.version}`),
    };
    expect(serviceRows.creation).not.toBeNull();
    expect(serviceRows.status).not.toBeNull();
    expect(serviceRows.evidence).not.toBeNull();
    expect(serviceRows.finding).not.toBeNull();
    expect(serviceRows.report).not.toBeNull();
    expect(serviceRows.resolved).not.toBeNull();

    // Fresh handler on a FRESH service instance (its in-memory write-through
    // cache must not mask the Mongo delete), rows deleted so the handler is the
    // only writer. It must recreate byte-identical rows.
    await TimelineEventModel.deleteMany({ investigationId: inv.id });
    const handlerService = new TimelineService(new MongoTimelineRepository());
    const handler = new TimelineHandler(handlerService);
    await handler.handle(creationEvent!);
    await handler.handle(statusEvent!);
    await handler.handle(evidenceEvent!);
    await handler.handle(findingEvent!);
    await handler.handle(reportEvent!);
    await handler.handle(resolvedEvent!);

    expect(await rowFor(inv.id, `${inv.id}:investigation-created`)).toEqual(serviceRows.creation);
    expect(await rowFor(inv.id, `${inv.id}:status:v${started.version}`)).toEqual(serviceRows.status);
    expect(await rowFor(inv.id, `${inv.id}:evidence:v${evidence.version}`)).toEqual(serviceRows.evidence);
    expect(await rowFor(inv.id, `${inv.id}:finding:v${withFinding.investigation.version}`)).toEqual(serviceRows.finding);
    expect(await rowFor(inv.id, `${inv.id}:report:v${withReport.investigation.version}`)).toEqual(serviceRows.report);
    expect(await rowFor(inv.id, `${inv.id}:resolved:v${resolved.version}`)).toEqual(serviceRows.resolved);
  });

  it("(b) two events of the same kind in one version bump get distinct identities and rows", async () => {
    const inv = Investigation.create({
      title: "same-version",
      description: "two metadata events",
      severity: "high",
      trigger: testTrigger(),
      createdBy: "U-timeline-test",
    });
    await repo.create(inv);
    await InvestigationModel.updateOne({ _id: inv.id }, { $set: { pendingEvents: [] } });

    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.updateMetadata("a", 1);
    loaded!.updateMetadata("b", 2);
    const version = loaded!.version + 1;
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const events = (doc?.pendingEvents ?? []).filter((event) => event.eventType === "MetadataUpdated");
    expect(events).toHaveLength(2);
    expect(events[0]!.version).toBe(version);
    expect(events[0]!.index).toBe(0);
    expect(events[1]!.index).toBe(1);
    expect(events[0]!.eventId).not.toBe(events[1]!.eventId);

    const identity0 = timelineIdentityForKind("metadata", version, events[0]!.index);
    const identity1 = timelineIdentityForKind("metadata", version, events[1]!.index);
    expect(identity0).toBe(`metadata:v${version}`);
    expect(identity1).toBe(`metadata:v${version}:1`);
    expect(identity0).not.toBe(identity1);

    // Same-kind handler rows: index 0 omits the suffix, index 1 keeps it, so
    // they do not collapse into a single idempotent row.
    await TimelineEventModel.deleteMany({ investigationId: inv.id });
    const handler = new TimelineHandler(new TimelineService(new MongoTimelineRepository()));
    const base = {
      eventType: "StatusChanged",
      occurredAt: new Date(),
      investigationId: inv.id,
      version,
      payload: { from: "draft", to: "collecting_evidence" },
    };
    await handler.handle({
      ...base,
      eventId: `${inv.id}:${version}:0`,
    } as IDomainEvent);
    await handler.handle({
      ...base,
      eventId: `${inv.id}:${version}:1`,
    } as IDomainEvent);

    const rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    const ids = rows.map((row) => String(row._id)).sort();
    expect(ids).toEqual([`${inv.id}:status:v${version}`, `${inv.id}:status:v${version}:1`].sort());
  });

  it("(c) duplicate delivery produces exactly one row per event", async () => {
    const inv = Investigation.create({
      title: "duplicate",
      description: "duplicate delivery",
      severity: "high",
      trigger: testTrigger(),
      createdBy: "U-timeline-test",
    });
    await repo.create(inv);

    const loaded = await repo.findById(inv.id);
    expect(loaded).not.toBeNull();
    loaded!.beginEvidenceCollection("U-starter");
    await repo.update(loaded!);

    const doc = await InvestigationModel.findById(inv.id).lean();
    const event = (doc?.pendingEvents ?? []).find((candidate) => candidate.eventType === "StatusChanged");
    expect(event).toBeDefined();

    const domainEvent: IDomainEvent = {
      eventId: event!.eventId,
      eventType: "StatusChanged",
      occurredAt: new Date(event!.occurredAt),
      investigationId: inv.id,
      version: event!.version,
      payload: event!.payload,
    };

    // Three independent handler instances (fresh caches) so idempotency is
    // proven by the Mongo `_id` uniqueness, not by an in-memory cache.
    for (let delivery = 0; delivery < 3; delivery++) {
      const handler = new TimelineHandler(new TimelineService(new MongoTimelineRepository()));
      await handler.handle(domainEvent);
    }

    const rows = await TimelineEventModel.find({
      investigationId: inv.id,
      type: TimelineEventType.StatusChanged,
    }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:status:v2`)).toHaveLength(1);
  });

  it("uses event:${eventId} only for legacy events without a version", async () => {
    const inv = Investigation.create({
      title: "legacy",
      description: "no version",
      severity: "high",
      trigger: testTrigger(),
      createdBy: "U-timeline-test",
    });
    await repo.create(inv);

    const handler = new TimelineHandler(new TimelineService(new MongoTimelineRepository()));
    const legacyEvent = {
      eventId: "legacy-evt",
      eventType: "StatusChanged",
      occurredAt: new Date(),
      investigationId: inv.id,
      payload: { to: "collecting_evidence" },
    } as IDomainEvent;

    await handler.handle(legacyEvent);
    await new TimelineHandler(new TimelineService(new MongoTimelineRepository())).handle(legacyEvent);

    const rows = await TimelineEventModel.find({ investigationId: inv.id }).lean();
    expect(rows.filter((row) => String(row._id) === `${inv.id}:event:legacy-evt`)).toHaveLength(1);
  });
});
