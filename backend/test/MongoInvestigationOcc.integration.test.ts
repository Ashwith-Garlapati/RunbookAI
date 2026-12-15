/**
 * MongoDB integration tests for Optimistic Concurrency Control (OCC) on the
 * Investigation aggregate.
 *
 * These tests verify that the version filter used by update() is the version
 * AS LOADED, that each successful write advances the persisted version by
 * exactly one, and that concurrent writers cannot silently overwrite each
 * other. Set MONGODB_TEST_URI to a local MongoDB replica set to run them; the
 * suite is skipped only when no local URI is supplied.
 */

import { randomUUID } from "node:crypto";

import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { InvestigationStatus, InvestigationConcurrencyError } from "../domains/investigation/InvestigationStatus.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { MongoInvestigationRepository } from "../infrastructure/MongoInvestigationRepository.js";
import { InvestigationModel } from "../models/Investigation.model.js";
import { TimelineEventModel } from "../models/InvestigationTimeline.model.js";

const uri = process.env.MONGODB_TEST_URI;

function newInvestigation(title: string): Investigation {
  return Investigation.create({
    title,
    description: "OCC integration test",
    severity: "high",
    trigger: Trigger.create({
      source: TriggerSource.Slack,
      type: TriggerType.Mention,
      actor: "U-occ",
    }),
    createdBy: "U-occ",
  });
}

describe.skipIf(!uri)("Investigation OCC integration", () => {
  const repository = new MongoInvestigationRepository();

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `occ_test_${Date.now().toString().slice(-6)}` });
    await InvestigationModel.init();
    await TimelineEventModel.init();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  it("throws InvestigationConcurrencyError on version mismatch during update", async () => {
    const investigation = newInvestigation("OCC mismatch");
    await repository.create(investigation);

    const first = await repository.findById(investigation.id);
    const second = await repository.findById(investigation.id);
    expect(first?.version).toBe(1);
    expect(second?.version).toBe(1);

    // First writer wins and advances the persisted version.
    first!.beginEvidenceCollection();
    const updated = await repository.update(first!);
    expect(updated.version).toBe(2);

    // Second writer still carries the version it loaded (1) and must lose.
    second!.beginEvidenceCollection();
    await expect(repository.update(second!)).rejects.toThrow(InvestigationConcurrencyError);
  });

  it("allows update when version matches the persisted version", async () => {
    const investigation = newInvestigation("OCC valid update");
    await repository.create(investigation);
    const versionAfterCreate = investigation.version;

    const loaded = await repository.findById(investigation.id);
    expect(loaded?.version).toBe(versionAfterCreate);

    loaded!.beginEvidenceCollection();
    const updated = await repository.update(loaded!);

    expect(updated.status).toBe(InvestigationStatus.CollectingEvidence);
    expect(updated.version).toBe(versionAfterCreate + 1);
  });

  it("increments version by exactly one on each successful update", async () => {
    const investigation = newInvestigation("OCC version increment");
    await repository.create(investigation);

    const loaded = await repository.findById(investigation.id);
    const versions: number[] = [loaded!.version];

    for (let i = 0; i < 3; i++) {
      loaded!.updateMetadata(`round-${i}`, i);
      await repository.update(loaded!);
      versions.push(loaded!.version);
    }

    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBe(versions[i - 1] + 1);
    }

    const reloaded = await repository.findById(investigation.id);
    expect(reloaded?.version).toBe(versions[versions.length - 1]);
  });

  it("persists exactly version+1 when an aggregate accumulates several events", async () => {
    const investigation = newInvestigation("OCC several events");
    await repository.create(investigation);

    const loaded = await repository.findById(investigation.id);
    expect(loaded?.version).toBe(1);

    // Three domain events on the aggregate before a single write.
    loaded!.beginEvidenceCollection();
    loaded!.attachEvidence("evidence-1");
    loaded!.attachEvidence("evidence-2");

    const persisted = await repository.update(loaded!);
    expect(persisted.version).toBe(2);

    const reloaded = await repository.findById(investigation.id);
    expect(reloaded?.version).toBe(2);
    expect(reloaded?.evidenceIds).toEqual(["evidence-1", "evidence-2"]);
  });

  it("allows exactly one of two concurrent writers to win", async () => {
    const investigation = newInvestigation("OCC concurrent writers");
    await repository.create(investigation);

    const [a, b] = await Promise.all([
      repository.findById(investigation.id),
      repository.findById(investigation.id),
    ]);
    expect(a?.version).toBe(1);
    expect(b?.version).toBe(1);

    a!.beginEvidenceCollection();
    b!.beginEvidenceCollection();

    const results = await Promise.allSettled([
      repository.update(a!),
      repository.update(b!),
    ]);

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      InvestigationConcurrencyError,
    );

    const reloaded = await repository.findById(investigation.id);
    expect(reloaded?.version).toBe(2);
  });

  it("updates a legacy document without a version field once, then enforces versions", async () => {
    const id = `legacy_${randomUUID()}`;
    const now = new Date();
    await InvestigationModel.collection.insertOne({
      _id: id,
      title: "Legacy investigation",
      description: "predates OCC versioning",
      severity: "low",
      status: InvestigationStatus.Draft,
      trigger: {
        id: "legacy-trigger",
        source: TriggerSource.Slack,
        type: TriggerType.Mention,
        actor: "U-legacy",
        payload: {},
        timestamp: now,
        metadata: {},
      },
      createdBy: "U-legacy",
      createdAt: now,
      updatedAt: now,
      affectedServices: [],
      tags: [],
      evidenceIds: [],
      findingIds: [],
      timelineEventIds: [],
      metadata: {},
    });

    const loaded = await repository.findById(id);
    const stale = await repository.findById(id);
    expect(loaded?.version).toBe(0);
    expect(stale?.version).toBe(0);

    // The one-time legacy bootstrap applies at expected version 0.
    loaded!.updateMetadata("migrated", true);
    const firstWrite = await repository.update(loaded!);
    expect(firstWrite.version).toBe(1);

    // Once a version exists, the legacy branch no longer applies.
    await expect(repository.update(stale!)).rejects.toBeInstanceOf(
      InvestigationConcurrencyError,
    );

    const reloaded = await repository.findById(id);
    expect(reloaded?.version).toBe(1);
    reloaded!.updateMetadata("second", true);
    const secondWrite = await repository.update(reloaded!);
    expect(secondWrite.version).toBe(2);
  });

  it("persists all 10 parallel addEvidence calls through InvestigationService", async () => {
    const investigation = newInvestigation("OCC parallel evidence");
    await repository.create(investigation);

    const service = new InvestigationService(
      repository,
      new InProcessEventBus(),
      new TimelineService(),
    );

    const evidenceIds = Array.from({ length: 10 }, (_, index) => `parallel-evidence-${index}`);

    const results = await Promise.all(
      evidenceIds.map((evidenceId) => service.attachEvidence(investigation.id, evidenceId)),
    );
    expect(results).toHaveLength(10);

    const reloaded = await repository.findById(investigation.id);
    expect(reloaded?.evidenceIds).toHaveLength(10);
    for (const evidenceId of evidenceIds) {
      expect(reloaded?.evidenceIds).toContain(evidenceId);
    }
    // 1 creation write + 10 successful evidence writes.
    expect(reloaded?.version).toBe(11);
  });
});
