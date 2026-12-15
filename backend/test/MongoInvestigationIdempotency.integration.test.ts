/**
 * MongoDB integration tests for tenant-scoped, atomic investigation creation
 * idempotency and timeline-after-persist semantics.
 *
 * These tests exercise the real unique indexes and the real TimelineService
 * repository, because the guarantees under test are cross-process:
 * - one document per (teamId, idempotencyKey), even with 20 concurrent callers
 * - one durable creation timeline entry per investigation
 * - the same key in two teams is allowed
 * - the same key with a different payload is rejected
 * - a failed optimistic-concurrency attempt records no timeline entry
 *
 * Set MONGODB_TEST_URI to a local MongoDB replica set to run them; the suite
 * is skipped only when no local URI is supplied.
 */

import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import {
  InvestigationConcurrencyError,
  InvestigationStatus,
  IdempotencyConflictError,
  MissingIdempotencyTeamError,
} from "../domains/investigation/InvestigationStatus.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import type { InvestigationId } from "../domains/investigation/types.js";
import type {
  IInvestigationRepository,
  PendingInvestigationParams,
} from "../domains/investigation/InvestigationRepository.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { MongoInvestigationRepository } from "../infrastructure/MongoInvestigationRepository.js";
import { MongoTimelineRepository } from "../infrastructure/MongoTimelineRepository.js";
import { InvestigationModel } from "../models/Investigation.model.js";
import { TimelineEventModel } from "../models/InvestigationTimeline.model.js";

const uri = process.env.MONGODB_TEST_URI;

function testTrigger(): Trigger {
  return Trigger.create({
    source: TriggerSource.Slack,
    type: TriggerType.Mention,
    actor: "U-idempotency",
  });
}

function createParams(teamId: string, idempotencyKey: string, title: string) {
  return {
    title,
    description: "Idempotent creation integration test",
    severity: "high",
    trigger: testTrigger(),
    createdBy: "U-idempotency",
    idempotencyKey,
    context: { teamId, actor: "U-idempotency" },
  };
}

/**
 * Delegates to the real repository but fails the first update as if another
 * writer had advanced the version first. This forces InvestigationService's
 * retry loop without weakening the real Mongo concurrency filter.
 */
class ConflictOnceRepository implements IInvestigationRepository {
  private remainingFailures = 1;
  private readonly inner = new MongoInvestigationRepository();

  create(investigation: Investigation): Promise<Investigation> {
    return this.inner.create(investigation);
  }

  createOrFindByConversation(
    investigation: Investigation,
    identity: {
      conversationKey: string;
      teamId: string;
      channelId: string;
      threadTs?: string;
      rootMessageTs?: string;
    },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    return this.inner.createOrFindByConversation(investigation, identity);
  }

  createOrFindByIncident(
    investigation: Investigation,
    identity: { teamId: string; incidentId: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    return this.inner.createOrFindByIncident(investigation, identity);
  }

  async update(investigation: Investigation): Promise<Investigation> {
    if (this.remainingFailures > 0) {
      this.remainingFailures -= 1;
      throw new InvestigationConcurrencyError(investigation.version, investigation.version + 1);
    }
    return this.inner.update(investigation);
  }

  findById(id: InvestigationId): Promise<Investigation | null> {
    return this.inner.findById(id);
  }

  findByStatus(status: InvestigationStatus): Promise<Investigation[]> {
    return this.inner.findByStatus(status);
  }

  findActive(): Promise<Investigation[]> {
    return this.inner.findActive();
  }

  findBySlackChannel(channelId: string): Promise<Investigation[]> {
    return this.inner.findBySlackChannel(channelId);
  }

  findReusableBySlackThread(
    teamId: string,
    channelId: string,
    threadTs: string,
  ): Promise<Investigation[]> {
    return this.inner.findReusableBySlackThread(teamId, channelId, threadTs);
  }

  findReusableBySlackChannel(teamId: string, channelId: string): Promise<Investigation[]> {
    return this.inner.findReusableBySlackChannel(teamId, channelId);
  }

  findReusableByMessageTs(
    teamId: string,
    channelId: string,
    messageTs: string,
  ): Promise<Investigation[]> {
    return this.inner.findReusableByMessageTs(teamId, channelId, messageTs);
  }

  findByReusableSlackUser(params: {
    teamId: string;
    createdBy: string;
    createdAfter: Date;
  }): Promise<Investigation[]> {
    return this.inner.findByReusableSlackUser(params);
  }

  findCompleted(): Promise<Investigation[]> {
    return this.inner.findCompleted();
  }

  findByIncidentId(teamId: string, incidentId: string): Promise<Investigation | null> {
    return this.inner.findByIncidentId(teamId, incidentId);
  }

  findByIdempotencyKey(teamId: string, idempotencyKey: string): Promise<Investigation | null> {
    return this.inner.findByIdempotencyKey(teamId, idempotencyKey);
  }

  createOrFindByIdempotencyKey(
    teamId: string,
    idempotencyKey: string,
    fingerprint: string,
    params: PendingInvestigationParams,
  ): Promise<{ investigation: Investigation; created: boolean }> {
    return this.inner.createOrFindByIdempotencyKey(teamId, idempotencyKey, fingerprint, params);
  }

  async removePendingEvents(investigationId: InvestigationId, eventIds: readonly string[]): Promise<void> {
    await this.inner.removePendingEvents(investigationId, eventIds);
  }

  delete(id: InvestigationId): Promise<void> {
    return this.inner.delete(id);
  }
}

describe.skipIf(!uri)("Investigation idempotency integration", () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `idempotency_test_${Date.now().toString().slice(-6)}` });
    await InvestigationModel.init();
    await TimelineEventModel.init();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  function newService(repository: IInvestigationRepository = new MongoInvestigationRepository()) {
    return new InvestigationService(
      repository,
      new InProcessEventBus(),
      new TimelineService(new MongoTimelineRepository()),
    );
  }

  it("creates exactly one investigation and one creation entry for 20 concurrent identical requests", async () => {
    const teamId = "T-concurrent";
    const idempotencyKey = "delivery-concurrent-1";
    const service = newService();

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        service.createInvestigation(createParams(teamId, idempotencyKey, "Concurrent checkout failure")),
      ),
    );

    const ids = new Set(results.map((investigation) => investigation.id));
    expect(ids.size).toBe(1);
    const investigationId = results[0]!.id;

    expect(
      await InvestigationModel.countDocuments({
        "metadata.teamId": teamId,
        "metadata.idempotencyKey": idempotencyKey,
      }),
    ).toBe(1);

    const creationEvents = await TimelineEventModel.find({
      investigationId,
      type: TimelineEventType.InvestigationCreated,
    });
    expect(creationEvents).toHaveLength(1);
    expect(creationEvents[0]!._id).toBe(`${investigationId}:investigation-created`);

    const persisted = await InvestigationModel.findById(investigationId);
    expect(persisted?.timelineEventIds).toEqual([`${investigationId}:investigation-created`]);
    expect(persisted?.version).toBe(2);
  });

  it("scopes the same idempotency key to its team", async () => {
    const idempotencyKey = "shared-key-across-teams";
    const service = newService();

    const [teamA, teamB] = await Promise.all([
      service.createInvestigation(createParams("T-team-a", idempotencyKey, "Team A incident")),
      service.createInvestigation(createParams("T-team-b", idempotencyKey, "Team B incident")),
    ]);

    expect(teamA.id).not.toBe(teamB.id);
    expect(
      await InvestigationModel.countDocuments({ "metadata.idempotencyKey": idempotencyKey }),
    ).toBe(2);
  });

  it("rejects the same team and key with a different fingerprint", async () => {
    const teamId = "T-conflict";
    const idempotencyKey = "delivery-conflict-1";
    const service = newService();

    const first = await service.createInvestigation(
      createParams(teamId, idempotencyKey, "Original payload"),
    );

    await expect(
      service.createInvestigation(createParams(teamId, idempotencyKey, "Different payload")),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    expect(
      await InvestigationModel.countDocuments({
        "metadata.teamId": teamId,
        "metadata.idempotencyKey": idempotencyKey,
      }),
    ).toBe(1);
    const persisted = await InvestigationModel.findById(first.id);
    expect(persisted?.title).toBe("Original payload");
  });

  it("records exactly one timeline entry per persisted version after a conflict", async () => {
    const repository = new ConflictOnceRepository();
    const service = newService(repository);

    const investigation = Investigation.create({
      title: "Conflict retry investigation",
      description: "Timeline must be recorded after persistence",
      severity: "medium",
      trigger: testTrigger(),
      createdBy: "U-idempotency",
    });
    await repository.create(investigation);

    // The first update attempt is forced to lose; the retry succeeds.
    const updated = await service.changeStatus(
      investigation.id,
      InvestigationStatus.CollectingEvidence,
    );
    expect(updated.status).toBe(InvestigationStatus.CollectingEvidence);
    expect(updated.version).toBe(2);

    const statusEvents = await TimelineEventModel.find({
      investigationId: investigation.id,
      type: TimelineEventType.StatusChanged,
    });
    expect(statusEvents).toHaveLength(1);
    expect(statusEvents[0]!._id).toBe(`${investigation.id}:status:v2`);

    const persisted = await InvestigationModel.findById(investigation.id);
    expect(persisted?.timelineEventIds).toEqual([`${investigation.id}:status:v2`]);
  });

  it("rejects an idempotency key without a team", async () => {
    const service = newService();
    const { context: _context, ...paramsWithoutTeam } = createParams(
      "T-ignored",
      "delivery-no-team",
      "No team",
    );

    await expect(service.createInvestigation(paramsWithoutTeam)).rejects.toBeInstanceOf(
      MissingIdempotencyTeamError,
    );
  });
});
