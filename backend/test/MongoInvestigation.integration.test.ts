/**
 * MongoDB integration coverage for investigation identity and association.
 *
 * These tests require a real MongoDB instance. Set MONGODB_TEST_URI to run
 * them; in-memory repository tests cannot prove unique-index behavior across
 * concurrent application processes.
 */

import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import { InvestigationStatus } from "../domains/investigation/InvestigationStatus.js";
import { MongoInvestigationRepository } from "../infrastructure/MongoInvestigationRepository.js";
import { InvestigationModel } from "../models/Investigation.model.js";
import { TimelineEventModel } from "../models/InvestigationTimeline.model.js";
import { MongoTimelineRepository } from "../infrastructure/MongoTimelineRepository.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";

const uri = process.env.MONGODB_TEST_URI;

function createInvestigation(
  id: string,
  conversationKey: string,
  rootMessageTs = "",
  incidentId?: string,
  teamId = "T-mongo",
) {
  return Investigation.reconstitute({
    id: id as never,
    organizationId: teamId as never,
    title: "Mongo conversation investigation",
    description: "Concurrent identity integration test",
    severity: "medium",
    status: InvestigationStatus.Draft,
    trigger: Trigger.create({ source: TriggerSource.Slack, type: TriggerType.Mention, actor: "U-mongo" }),
    createdBy: "U-mongo" as never,
    createdAt: new Date(),
    updatedAt: new Date(),
    affectedServices: [],
    tags: [],
    evidenceIds: [],
    findingIds: [],
    timelineEventIds: [],
    metadata: {
      teamId,
      channelId: "C-canonical",
      threadTs: "",
      rootMessageTs,
      conversationKey,
    },
    ...(incidentId ? { incidentId } : {}),
  });
}

describe.skipIf(!uri)("Mongo investigation identity integration", () => {
  const repository = new MongoInvestigationRepository();

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `runbookai_investigation_test_${Date.now()}` });
    await InvestigationModel.init();
    await TimelineEventModel.init();
  });

  beforeEach(async () => {
    await InvestigationModel.deleteMany({});
    await TimelineEventModel.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  it("creates the unique indexes for primary incident and conversation identities", async () => {
    const indexes = await InvestigationModel.collection.indexes();
    const primary = indexes.find((index) => index.name === "idx_investigation_primary_incident_v2");
    const conversation = indexes.find((index) => index.name === "idx_investigation_conversation_identity_v1");

    expect(primary?.unique).toBe(true);
    expect(conversation?.unique).toBe(true);
  });

  it("enforces one primary investigation per (teamId, incidentId)", async () => {
    const incidentId = `incident-primary-${Date.now()}`;
    const first = createInvestigation("mongo-primary-a", "", "", incidentId);
    const duplicate = createInvestigation("mongo-primary-b", "", "", incidentId);

    await repository.create(first);
    await expect(repository.create(duplicate)).rejects.toMatchObject({ code: 11000 });

    const found = await repository.findByIncidentId("T-mongo", incidentId);
    expect(found?.id).toBe(first.id);
    expect(await InvestigationModel.countDocuments({ incidentId, "metadata.teamId": "T-mongo" })).toBe(1);
  });

  it("creates one primary investigation and one creation timeline row under concurrent retries", async () => {
    const incidentId = `incident-primary-race-${Date.now()}`;
    const timeline = new TimelineService(new MongoTimelineRepository());
    const service = new InvestigationService(repository, new InProcessEventBus(), timeline);
    const params = {
      title: "Primary incident investigation",
      description: "Concurrent primary provisioning integration test",
      severity: "high",
      trigger: Trigger.create({ source: TriggerSource.Slack, type: TriggerType.Mention, actor: "U-mongo" }),
      createdBy: "U-mongo" as never,
      teamId: "T-mongo",
      incidentId,
      metadata: { teamId: "T-mongo", channelId: "C-primary" },
    };

    const [first, second] = await Promise.all([
      service.createOrFindPrimaryInvestigation(params),
      service.createOrFindPrimaryInvestigation(params),
    ]);

    expect(first.investigation.id).toBe(second.investigation.id);
    expect([first.kind, second.kind].filter((kind) => kind === "created")).toHaveLength(1);
    expect(await InvestigationModel.countDocuments({ incidentId, "metadata.teamId": "T-mongo" })).toBe(1);
    expect(await TimelineEventModel.countDocuments({ investigationId: first.investigation.id })).toBe(1);
    expect(await TimelineEventModel.countDocuments({
      investigationId: { $ne: first.investigation.id },
      description: /Primary incident investigation/,
    })).toBe(0);
  });

  it("allows only one persisted investigation for concurrent claims of the same Slack message", async () => {
    const identity = {
      conversationKey: "mongo-conversation-key-1",
      teamId: "T-mongo",
      channelId: "C-canonical",
      rootMessageTs: "1712345678.000100",
    };

    const [first, second] = await Promise.all([
      repository.createOrFindByConversation(
        createInvestigation("mongo-investigation-a", identity.conversationKey, identity.rootMessageTs),
        identity,
      ),
      repository.createOrFindByConversation(
        createInvestigation("mongo-investigation-b", identity.conversationKey, identity.rootMessageTs),
        identity,
      ),
    ]);

    expect(first.investigation.id).toBe(second.investigation.id);
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
    expect(await InvestigationModel.countDocuments({ "metadata.conversationKey": identity.conversationKey })).toBe(1);
    expect(await InvestigationModel.countDocuments({
      "metadata.teamId": identity.teamId,
      "metadata.channelId": identity.channelId,
      "metadata.rootMessageTs": identity.rootMessageTs,
    })).toBe(1);
  });

  it("persists one timeline creation event under concurrent retries", async () => {
    const timeline = new TimelineService(new MongoTimelineRepository());
    const params = {
      investigationId: "mongo-timeline-idempotency",
      type: TimelineEventType.InvestigationCreated,
      description: "Investigation created",
    };

    const [first, second] = await Promise.all([
      timeline.recordIdempotent(params, "investigation-created"),
      timeline.recordIdempotent(params, "investigation-created"),
    ]);

    expect(first.id).toBe(second.id);
    expect(await TimelineEventModel.countDocuments({ investigationId: params.investigationId })).toBe(1);
  });

  it("finds investigations using the canonical metadata.channelId field", async () => {
    const identity = {
      conversationKey: "mongo-conversation-key-channel",
      teamId: "T-mongo",
      channelId: "C-canonical",
      rootMessageTs: "1712345678.000200",
    };
    await repository.createOrFindByConversation(
      createInvestigation("mongo-investigation-channel", identity.conversationKey, identity.rootMessageTs),
      identity,
    );

    const found = await repository.findBySlackChannel("C-canonical");
    expect(found.map((item) => item.id)).toContain("mongo-investigation-channel");
  });

  it("finds reusable thread and channel records using the canonical metadata fields", async () => {
    const identity = {
      conversationKey: "mongo-conversation-key-thread",
      teamId: "T-mongo",
      channelId: "C-thread-canonical",
      threadTs: "1712345678.000300",
    };
    const investigation = createInvestigation("mongo-investigation-thread", identity.conversationKey);
    investigation.updateMetadata("channelId", identity.channelId);
    investigation.updateMetadata("threadTs", identity.threadTs);
    await repository.createOrFindByConversation(investigation, identity);

    const byThread = await repository.findReusableBySlackThread(identity.teamId, identity.channelId, identity.threadTs);
    const byChannel = await repository.findReusableBySlackChannel(identity.teamId, identity.channelId);
    expect(byThread.map((item) => item.id)).toContain(investigation.id);
    expect(byChannel.map((item) => item.id)).toContain(investigation.id);
  });
});
