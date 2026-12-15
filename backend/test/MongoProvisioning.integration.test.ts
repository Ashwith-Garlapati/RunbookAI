/**
 * MongoDB integration tests for provisioning idempotency primitives.
 *
 * These require a real MongoDB (unique indexes, atomic upserts, CAS). Set
 * MONGODB_TEST_URI to run them; otherwise they are skipped. In-memory tests
 * cannot prove index/atomicity behavior across processes.
 */

import mongoose from "mongoose";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  WorkflowAlreadyExistsError,
  WorkflowVersionConflictError,
  type ProvisioningWorkflowState,
} from "../domains/incident/IncidentProvisioningWorkflow.js";
import {
  MongoProvisioningWorkflowRepository,
  WorkflowModel,
} from "../infrastructure/MongoProvisioningWorkflowRepository.js";
import { MongoProvisioningLeaseStore } from "../infrastructure/MongoProvisioningLeaseStore.js";
import { ProvisioningLeaseModel } from "../models/ProvisioningLease.model.js";
import { ExternalIncidentIdentityModel } from "../models/ExternalIncidentIdentity.model.js";
import { MongoIncidentRepository } from "../infrastructure/MongoIncidentRepository.js";

const uri = process.env.MONGODB_TEST_URI;

function state(id: string, key: string, version = 1): ProvisioningWorkflowState {
  const now = new Date();
  return {
    id,
    teamId: "T-mongo",
    operation: "incident.provision",
    status: "REQUEST_ACCEPTED",
    stage: "DECLARE",
    params: { teamId: "T-mongo", title: "Mongo incident", reporterId: "U1", actor: "U1", correlationId: "c", idempotencyKey: key },
    fingerprint: "f".repeat(64),
    requiresChannel: false,
    incidentId: undefined,
    channelId: undefined,
    channelName: undefined,
    investigationId: undefined,
    error: undefined,
    failedStage: undefined,
    attempts: 0,
    leaseToken: undefined,
    createdAt: now,
    updatedAt: now,
    version,
  };
}

describe.skipIf(!uri)("Provisioning Mongo integration", () => {
  const repo = new MongoProvisioningWorkflowRepository();
  const leases = new MongoProvisioningLeaseStore();

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `runbookai_provisioning_test_${Date.now()}` });
    await WorkflowModel.init();
    await ProvisioningLeaseModel.init();
    await ExternalIncidentIdentityModel.init();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  it("creates the logical-identity unique index", async () => {
    const indexes = await WorkflowModel.collection.indexes();
    const logical = indexes.find((index) => index.name === "idx_workflow_logical_identity");
    expect(logical).toBeDefined();
    expect(logical?.unique).toBe(true);
  });

  it("atomically allows only one logical record per (team, operation, key)", async () => {
    const a = state(`wf_${Date.now()}_a`, "mongo-key-1");
    const b = state(`wf_${Date.now()}_b`, "mongo-key-1");

    await repo.create(a);
    await expect(repo.create(b)).rejects.toBeInstanceOf(WorkflowAlreadyExistsError);

    const found = await repo.findByIdempotencyKey("T-mongo", "mongo-key-1");
    expect(found?.id).toBe(a.id);
  });

  it("fences state writes by lease token", async () => {
    const created = state(`wf_${Date.now()}_c`, "mongo-key-2");
    await repo.create(created);

    const lease = await leases.acquire(created.id, "worker-a", 60_000);
    expect(lease).not.toBeNull();
    expect(await repo.bindLease(created.id, lease!.token)).toBe(true);

    // Same workflow under a newer lease cannot accept the old token.
    await leases.release(created.id, lease!.token);
    const newer = await leases.acquire(created.id, "worker-b", 60_000);
    expect(newer!.token).toBeGreaterThan(lease!.token);

    // Bind the NEW lease token first (simulating the new worker claiming ownership).
    await repo.bindLease(created.id, newer!.token);

    // Now the OLD lease token should be rejected because the workflow's leaseToken
    // has been updated to the newer (higher) token.
    const next: ProvisioningWorkflowState = { ...created, version: created.version + 1, status: "INCIDENT_CREATED" };
    await expect(repo.update(next, { leaseToken: lease!.token })).rejects.toBeInstanceOf(
      WorkflowVersionConflictError,
    );

    // The new worker's token succeeds.
    await expect(repo.update(next, { leaseToken: newer!.token })).resolves.toBeDefined();
  });

  it("renews only the current, unexpired lease token", async () => {
    const workflowId = `wf_${Date.now()}_renewal`;
    const first = await leases.acquire(workflowId, "worker-a", 60_000);
    expect(first).not.toBeNull();
    expect(await leases.renew(workflowId, first!.token, 60_000)).toBe(true);

    await leases.release(workflowId, first!.token);
    const second = await leases.acquire(workflowId, "worker-b", 60_000);
    expect(second).not.toBeNull();
    expect(second!.token).toBeGreaterThan(first!.token);
    expect(await leases.renew(workflowId, first!.token, 60_000)).toBe(false);
    expect(await leases.renew(workflowId, second!.token, 60_000)).toBe(true);
  });

  it("enforces external incident identity ownership with a unique MongoDB mapping", async () => {
    const repository = new MongoIncidentRepository();
    const identity = {
      teamId: "T-mongo" as never,
      provider: "pagerduty",
      providerAccountId: "PD-account-1",
      externalIncidentId: `PD-${Date.now()}`,
    };
    const first = await repository.linkExternalIdentity({
      ...identity,
      internalIncidentId: "incident-a" as never,
    });
    const replay = await repository.linkExternalIdentity({
      ...identity,
      internalIncidentId: "incident-a" as never,
    });
    const conflictingOwner = await repository.linkExternalIdentity({
      ...identity,
      internalIncidentId: "incident-b" as never,
    });

    expect(first.kind).toBe("linked");
    expect(replay.kind).toBe("already_linked");
    expect(conflictingOwner.kind).toBe("conflict");
    expect(await repository.findIncidentByExternalIdentity(identity)).toBe("incident-a");
    expect(await ExternalIncidentIdentityModel.countDocuments({
      teamId: identity.teamId,
      provider: identity.provider,
      providerAccountId: identity.providerAccountId,
      externalIncidentId: identity.externalIncidentId,
    })).toBe(1);

    expect(await repository.unlinkExternalIdentity({
      ...identity,
      internalIncidentId: "incident-b" as never,
    })).toBe(false);
    expect(await repository.unlinkExternalIdentity({
      ...identity,
      internalIncidentId: "incident-a" as never,
    })).toBe(true);
    expect(await repository.findIncidentByExternalIdentity(identity)).toBeNull();
  });

  it("gives concurrent workers exactly one lease holder", async () => {
    const [a, b] = await Promise.all([
      leases.acquire("wf-concurrent-lease", "worker-1", 60_000),
      leases.acquire("wf-concurrent-lease", "worker-2", 60_000),
    ]);

    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});
