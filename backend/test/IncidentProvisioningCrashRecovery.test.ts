/**
 * Provisioning workflow idempotency + crash recovery tests.
 *
 * These tests deliberately exercise the SECOND request (retry) with the SAME
 * idempotency key after a failure, including a fresh workflow instance that
 * simulates a process restart. They assert that completed stages/resources are
 * reused and never duplicated.
 */

import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, it } from "vitest";

import {
  computeProvisioningFingerprint,
  IncidentProvisioningWorkflow,
  MemoryProvisioningLeaseStore,
  MemoryProvisioningWorkflowRepository,
  WorkflowVersionConflictError,
  type IProvisioningLeaseStore,
  type IProvisioningWorkflowRepository,
  type ProvisioningWorkflowState,
} from "../domains/incident/IncidentProvisioningWorkflow.js";
import type { IMembershipResolver } from "../domains/incident/IncidentRepository.js";
import { IncidentChannelConflictError } from "../domains/incident/IncidentRepository.js";
import { Incident, type DeclareIncidentParams } from "../domains/incident/Incident.js";
import { IncidentSeverity } from "../domains/incident/IncidentSeverity.js";
import { IncidentRole, MembershipLevel } from "../domains/incident/IncidentRoles.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import type { IInvestigationRepository, PendingInvestigationParams } from "../domains/investigation/InvestigationRepository.js";
import type { InvestigationId } from "../domains/investigation/types.js";
import type { Investigation } from "../domains/investigation/Investigation.js";
import type { InvestigationStatus } from "../domains/investigation/InvestigationStatus.js";
import { InvestigationConcurrencyError, IdempotencyConflictError } from "../domains/investigation/InvestigationStatus.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { PendingEventTracker } from "./support/PendingEventTracker.js";

// ---- Test doubles ---------------------------------------------------------

class FakeIncidentCoordinator {
  private readonly incidents = new Map<string, Incident>();
  private readonly byIdempotencyKey = new Map<string, Incident>();
  declareCalls = 0;
  attachCalls = 0;
  failNextDeclare = false;
  failNextAttach = false;

  async declare(params: DeclareIncidentParams & { correlationId: string }): Promise<Incident> {
    this.declareCalls += 1;
    if (this.failNextDeclare) {
      this.failNextDeclare = false;
      throw new Error("simulated temporary incident repository failure");
    }

    if (params.idempotencyKey) {
      const existing = this.byIdempotencyKey.get(`${params.teamId}:${params.idempotencyKey}`);
      if (existing) return existing;
    }

    const incident = Incident.declare({
      teamId: params.teamId,
      ...(params.organizationId ? { organizationId: params.organizationId } : {}),
      title: params.title,
      ...(params.description ? { description: params.description } : {}),
      ...(params.incidentType ? { incidentType: params.incidentType } : {}),
      ...(params.affectedService ? { affectedService: params.affectedService } : {}),
      ...(params.severity ? { severity: params.severity } : {}),
      reporterId: params.reporterId,
      originChannelId: params.originChannelId ?? null,
      originMessageTs: params.originMessageTs ?? null,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    });

    // Mirror real coordinator: assign provisional commander at declare time.
    if (params.defaultCommanderId) {
      incident.assignRole(params.reporterId, IncidentRole.IncidentCommander, params.defaultCommanderId);
    }

    this.incidents.set(incident.id, incident);
    if (params.idempotencyKey) {
      this.byIdempotencyKey.set(`${params.teamId}:${params.idempotencyKey}`, incident);
    }
    return incident;
  }

  async attachChannel(
    ctx: { teamId: string; actor: string; correlationId: string },
    incidentId: string,
    channelId: string,
    channelName: string,
    permalink: string | null,
  ): Promise<Incident> {
    this.attachCalls += 1;
    if (this.failNextAttach) {
      this.failNextAttach = false;
      throw new Error("simulated crash after Slack channel creation");
    }
    const incident = this.mustGet(incidentId);
    if (incident.channelId === channelId) return incident;
    incident.attachChannel(ctx.actor as never, channelId as never, channelName, permalink);
    return incident;
  }

  async setPrimaryInvestigationIdFromProvisioning(
    ctx: { teamId: string; actor: string; correlationId: string },
    incidentId: string,
    investigationId: string,
  ): Promise<Incident> {
    const incident = this.mustGet(incidentId);
    if (incident.teamId !== ctx.teamId) throw new Error("Incident belongs to a different team");
    if (incident.investigationId === investigationId) return incident;
    incident.setInvestigationId(ctx.actor as never, investigationId);
    return incident;
  }

  async linkExternalIdentity(
    ctx: { teamId: string; actor: string; correlationId: string },
    incidentId: string,
    provider: string,
    providerAccountId: string,
    externalIncidentId: string,
  ): Promise<Incident> {
    const incident = this.mustGet(incidentId);
    incident.linkExternalIdentity(ctx.actor as never, provider, providerAccountId, externalIncidentId);
    return incident;
  }

  async findByChannel(): Promise<Incident | null> {
    return null;
  }

  async get(id: string): Promise<Incident | null> {
    return this.incidents.get(id) ?? null;
  }

  incidentCount(): number {
    return this.incidents.size;
  }

  private mustGet(id: string): Incident {
    const incident = this.incidents.get(id);
    if (!incident) throw new Error(`Incident not found: ${id}`);
    return incident;
  }
}

class FakeInvestigationRepository implements IInvestigationRepository {
  private readonly items = new Map<string, Investigation>();
  private readonly versions = new Map<string, number>();
  private readonly conversationIndex = new Map<string, string>();
  private readonly pending = new PendingEventTracker();
  failNextCreate = false;
  createCalls = 0;

  async create(investigation: Investigation): Promise<Investigation> {
    this.createCalls += 1;
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("Investigation service unavailable");
    }
    if (this.items.has(investigation.id)) throw new Error("duplicate key: E11000");
    // Initialize version for new investigations
    if (investigation.version === undefined || investigation.version === 0) {
      investigation._setVersion(1);
    }
    this.items.set(investigation.id, investigation);
    this.versions.set(investigation.id, investigation.version);
    this.pending.record(investigation);
    const key = String(investigation.metadata.conversationKey ?? "");
    if (key) this.conversationIndex.set(key, investigation.id);
    return investigation;
  }

  async createOrFindByConversation(
    investigation: Investigation,
    identity: { conversationKey: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    const existingId = this.conversationIndex.get(identity.conversationKey);
    const existing = existingId ? this.items.get(existingId) : undefined;
    if (existing) return { investigation: existing, created: false };
    await this.create(investigation);
    return { investigation, created: true };
  }

  async createOrFindByIncident(
    investigation: Investigation,
    identity: { teamId: string; incidentId: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    const existing = [...this.items.values()].find(
      (item) => item.metadata.teamId === identity.teamId && item.incidentId === identity.incidentId,
    );
    if (existing) return { investigation: existing, created: false };
    await this.create(investigation);
    return { investigation, created: true };
  }

  async update(investigation: Investigation): Promise<Investigation> {
    const expectedVersion = investigation.version;
    const currentVersion = this.versions.get(investigation.id);
    if (currentVersion === undefined) {
      throw new Error("Investigation not found");
    }
    if (currentVersion !== expectedVersion) {
      throw new InvestigationConcurrencyError(expectedVersion, currentVersion);
    }
    investigation._setVersion(currentVersion + 1);
    this.versions.set(investigation.id, currentVersion + 1);
    this.items.set(investigation.id, investigation);
    this.pending.record(investigation);
    return investigation;
  }

  async findById(id: string): Promise<Investigation | null> {
    return this.items.get(id) ?? null;
  }

  async findByStatus(_status: InvestigationStatus): Promise<Investigation[]> {
    return [];
  }

  async findActive(): Promise<Investigation[]> {
    return [];
  }

  async findBySlackChannel(_channelId: string): Promise<Investigation[]> {
    return [];
  }

  async findReusableBySlackThread(): Promise<Investigation[]> {
    return [];
  }

  async findReusableBySlackChannel(): Promise<Investigation[]> {
    return [];
  }

  async findReusableByMessageTs(): Promise<Investigation[]> {
    return [];
  }

  async findByReusableSlackUser(): Promise<Investigation[]> {
    return [];
  }

  async findCompleted(): Promise<Investigation[]> {
    return [];
  }

  async findByIncidentId(teamId: string, incidentId: string): Promise<Investigation | null> {
    for (const investigation of this.items.values()) {
      if (investigation.metadata.teamId === teamId && investigation.incidentId === incidentId) {
        return investigation;
      }
    }
    return null;
  }

  async findByIdempotencyKey(teamId: string, idempotencyKey: string): Promise<Investigation | null> {
    for (const investigation of this.items.values()) {
      if (
        investigation.metadata.teamId === teamId &&
        investigation.metadata.idempotencyKey === idempotencyKey
      ) {
        return investigation;
      }
    }
    return null;
  }

  async createOrFindByIdempotencyKey(
    teamId: string,
    idempotencyKey: string,
    fingerprint: string,
    params: PendingInvestigationParams,
  ): Promise<{ investigation: Investigation; created: boolean }> {
    const existing = await this.findByIdempotencyKey(teamId, idempotencyKey);
    if (existing) {
      const existingFingerprint = String(existing.metadata.requestFingerprint ?? "");
      if (existingFingerprint !== fingerprint) {
        throw new IdempotencyConflictError(teamId, idempotencyKey, existing.id);
      }
      return { investigation: existing, created: false };
    }

    const investigation = Investigation.create({
      ...params,
      metadata: {
        ...(params.metadata ?? {}),
        teamId,
        idempotencyKey,
        requestFingerprint: fingerprint,
      },
      idempotencyKey,
      requestFingerprint: fingerprint,
    });
    await this.create(investigation);
    return { investigation, created: true };
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
    this.versions.delete(id);
    this.pending.forget(id);
  }

  async removePendingEvents(investigationId: InvestigationId, eventIds: readonly string[]): Promise<void> {
    this.pending.remove(investigationId, eventIds);
  }

  count(): number {
    return this.items.size;
  }
}

class MockSlackClient {
  createCalls = 0;
  inviteCalls = 0;
  failCreate = false;
  readonly created: Array<{ id: string; name: string; topic?: string }> = [];

  conversations = {
    create: async (args: { name: string; is_private?: boolean }) => {
      this.createCalls += 1;
      if (this.failCreate) throw new Error("Slack API error: channel creation failed");
      const channel = { id: `C${randomUUID().slice(0, 8)}`, name: args.name };
      this.created.push(channel);
      return { channel };
    },
    invite: async () => {
      this.inviteCalls += 1;
      return { ok: true };
    },
    info: async (args: { channel: string }) => {
      const found = this.created.find((channel) => channel.id === args.channel);
      return {
        channel: found
          ? { id: found.id, name: found.name, topic: { value: found.topic ?? "" } }
          : undefined,
      };
    },
    setTopic: async (args: { channel: string; topic: string }) => {
      const found = this.created.find((channel) => channel.id === args.channel);
      if (!found) throw new Error("channel_not_found");
      found.topic = args.topic;
      return { ok: true };
    },
    list: async () => ({ channels: [...this.created] }),
  };

  chat = {
    getPermalink: async (args: { channel: string }) => ({
      permalink: `https://slack.example/archives/${args.channel}`,
    }),
  };
}

/**
 * Delegating repo that drops the channel-ID write and the immediate
 * failure-state write, simulating a process killed right after Slack returns.
 * In `crashMode` it also skips lease-fence cleanup, as a dead process would.
 */
class FailingUpdateRepo implements IProvisioningWorkflowRepository {
  writesToDrop = 0;
  crashMode = false;

  constructor(private readonly inner: MemoryProvisioningWorkflowRepository) {}

  create(state: ProvisioningWorkflowState): Promise<ProvisioningWorkflowState> {
    return this.inner.create(state);
  }

  async update(
    state: ProvisioningWorkflowState,
    expected?: { leaseToken?: number },
  ): Promise<ProvisioningWorkflowState> {
    if (this.writesToDrop > 0 && state.channelId && state.stage === "CHANNEL") {
      this.writesToDrop -= 1;
      throw new Error("simulated process termination before channel-ID state write");
    }
    if (this.writesToDrop > 0 && state.error) {
      this.writesToDrop -= 1;
      throw new Error("simulated process termination before failure-state write");
    }
    return this.inner.update(state, expected);
  }

  findById(id: string): Promise<ProvisioningWorkflowState | null> {
    return this.inner.findById(id);
  }

  findByIdempotencyKey(teamId: string, key: string): Promise<ProvisioningWorkflowState | null> {
    return this.inner.findByIdempotencyKey(teamId, key);
  }

  bindLease(id: string, token: number): Promise<boolean> {
    return this.inner.bindLease(id, token);
  }

  async clearLease(id: string, token: number): Promise<void> {
    // A killed process never runs its cleanup path.
    if (this.crashMode) return;
    return this.inner.clearLease(id, token);
  }
}

/** Lease store whose owner dies: it acquires but never releases. */
class CrashingLeaseStore implements IProvisioningLeaseStore {
  constructor(private readonly inner: MemoryProvisioningLeaseStore) {}

  acquire(workflowId: string, owner: string, ttlMs: number) {
    return this.inner.acquire(workflowId, owner, ttlMs);
  }

  renew(workflowId: string, token: number, ttlMs: number) {
    return this.inner.renew(workflowId, token, ttlMs);
  }

  async release(): Promise<void> {
    // Process died before cleanup; the lease must expire naturally.
  }

  get(workflowId: string) {
    return this.inner.get(workflowId);
  }
}

/** Drops the state write that would persist a freshly created investigation ID. */
class DropInvestigationPersistRepo implements IProvisioningWorkflowRepository {
  private dropped = false;

  constructor(private readonly inner: MemoryProvisioningWorkflowRepository) {}

  create(state: ProvisioningWorkflowState): Promise<ProvisioningWorkflowState> {
    return this.inner.create(state);
  }

  async update(
    state: ProvisioningWorkflowState,
    expected?: { leaseToken?: number },
  ): Promise<ProvisioningWorkflowState> {
    if (!this.dropped && state.investigationId) {
      this.dropped = true;
      throw new Error("simulated crash before investigationId state write");
    }
    return this.inner.update(state, expected);
  }

  findById(id: string): Promise<ProvisioningWorkflowState | null> {
    return this.inner.findById(id);
  }

  findByIdempotencyKey(teamId: string, key: string): Promise<ProvisioningWorkflowState | null> {
    return this.inner.findByIdempotencyKey(teamId, key);
  }

  bindLease(id: string, token: number): Promise<boolean> {
    return this.inner.bindLease(id, token);
  }

  clearLease(id: string, token: number): Promise<void> {
    return this.inner.clearLease(id, token);
  }
}

// ---- Setup ----------------------------------------------------------------

function createTestDeps() {
  const workflowRepo = new MemoryProvisioningWorkflowRepository();
  const leaseStore = new MemoryProvisioningLeaseStore();
  const investigationRepo = new FakeInvestigationRepository();
  const coordinator = new FakeIncidentCoordinator();
  const eventBus = new InProcessEventBus();
  const timelineService = new TimelineService();
  const investigationService = new InvestigationService(investigationRepo, eventBus, timelineService);

  const membershipResolver: IMembershipResolver = {
    resolveLevel: async (_teamId, userId) =>
      userId === "U12345" ? MembershipLevel.Member : (undefined as unknown as MembershipLevel),
  };

  return {
    workflowRepo,
    leaseStore,
    investigationRepo,
    coordinator,
    investigationService,
    membershipResolver,
  };
}

function createWorkflow(
  deps: ReturnType<typeof createTestDeps>,
  repo: IProvisioningWorkflowRepository = deps.workflowRepo,
  leaseOwner = "worker-1",
  leaseStore: IProvisioningLeaseStore = deps.leaseStore,
): IncidentProvisioningWorkflow {
  return new IncidentProvisioningWorkflow(
    deps.coordinator,
    deps.investigationService,
    repo,
    leaseStore,
    deps.membershipResolver,
    { leaseTtlMs: 60_000, leaseOwner },
  );
}

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    teamId: "T1",
    actor: "U12345",
    reporterId: "U12345",
    title: "Database outage",
    description: "Primary is down",
    severity: IncidentSeverity.Major,
    correlationId: "corr-1",
    idempotencyKey: "idem-123",
    ...overrides,
  } as never;
}

describe("IncidentProvisioningWorkflow - durable idempotency and recovery", () => {
  it("renews only the current unexpired lease token", async () => {
    const leases = new MemoryProvisioningLeaseStore();
    const first = await leases.acquire("wf-lease-renew", "worker-a", 60_000);
    expect(first).not.toBeNull();
    expect(await leases.renew("wf-lease-renew", first!.token, 60_000)).toBe(true);

    leases.expire("wf-lease-renew");
    expect(await leases.renew("wf-lease-renew", first!.token, 60_000)).toBe(false);

    const second = await leases.acquire("wf-lease-renew", "worker-b", 60_000);
    expect(second!.token).toBeGreaterThan(first!.token);
    expect(await leases.renew("wf-lease-renew", first!.token, 60_000)).toBe(false);
    expect(await leases.renew("wf-lease-renew", second!.token, 60_000)).toBe(true);
  });

  it("rejects provisioning without a stable idempotency key", async () => {
    const deps = createTestDeps();
    const workflow = createWorkflow(deps);
    const result = await workflow.provision(baseParams({ idempotencyKey: undefined }));
    expect(result.status).toBe("FAILED");
    expect(result.error).toMatch(/idempotencyKey is required/);
    expect(deps.coordinator.incidentCount()).toBe(0);
  });

  let deps: ReturnType<typeof createTestDeps>;
  let slackClient: MockSlackClient;
  let workflow: IncidentProvisioningWorkflow;

  beforeEach(() => {
    deps = createTestDeps();
    slackClient = new MockSlackClient();
    workflow = createWorkflow(deps);
  });

  it("provisions exactly one incident, channel, and investigation", async () => {
    const result = await workflow.provision(baseParams({ slackClient }));

    expect(result.status).toBe("COMPLETED");
    expect(result.success).toBe(true);
    expect(result.idempotentHit).toBe(false);
    expect(result.incidentId).toBeDefined();
    expect(result.channelId).toBeDefined();
    expect(result.investigationId).toBeDefined();
    expect(slackClient.created[0]?.topic).toContain(`[runbookai:incident=${result.incidentId};workflow=`);

    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(slackClient.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
  });

  it("replays a completed operation without provisioning again", async () => {
    const first = await workflow.provision(baseParams({ slackClient }));
    const second = await workflow.provision(baseParams({ slackClient }));

    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBe(first.channelId);
    expect(second.investigationId).toBe(first.investigationId);

    expect(deps.coordinator.declareCalls).toBe(1);
    expect(slackClient.createCalls).toBe(1);
    expect(deps.investigationRepo.createCalls).toBe(1);
  });

  it("resumes after investigation creation fails, preserving incident and channel IDs", async () => {
    deps.investigationRepo.failNextCreate = true;

    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(first.success).toBe(false);
    expect(first.error).toContain("Investigation service unavailable");
    expect(first.incidentId).toBeDefined();
    expect(first.channelId).toBeDefined();
    expect(first.investigationId).toBeUndefined();

    const failedRecord = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(failedRecord?.status).toBe("RETRYABLE");
    expect(failedRecord?.failedStage).toBe("INVESTIGATION");
    expect(failedRecord?.attempts).toBe(1);

    const second = await workflow.provision(baseParams({ slackClient }));
    expect(second.status).toBe("COMPLETED");
    expect(second.success).toBe(true);
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBe(first.channelId);
    expect(second.investigationId).toBeDefined();

    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(deps.coordinator.declareCalls).toBe(1);
    expect(slackClient.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
    expect(deps.investigationRepo.createCalls).toBe(2); // one failed, one succeeded
  });

  it("uses the original persisted request configuration and Trigger on retry", async () => {
    deps.coordinator.failNextDeclare = true;
    const originalTrigger = Trigger.create({
      source: TriggerSource.PagerDuty,
      type: TriggerType.Webhook,
      actor: "pagerduty",
      payload: { eventId: "PD-EVENT-ORIGINAL" },
      metadata: { providerAccountId: "PD-ACCOUNT-1" },
    });

    const first = await workflow.provision(
      baseParams({ slackClient, defaultCommanderId: "U-COMMANDER-ORIGINAL", trigger: originalTrigger }),
    );
    expect(first.status).toBe("RETRYABLE");
    expect(first.incidentId).toBeUndefined();

    // Simulate a config change and a caller that no longer supplies the
    // original Trigger. The durable request snapshot must remain authoritative.
    const second = await workflow.provision(
      baseParams({ slackClient, defaultCommanderId: "U-COMMANDER-NEW" }),
    );
    expect(second.status).toBe("COMPLETED");

    const incident = await deps.coordinator.get(second.incidentId!);
    expect(incident?.currentRoles[IncidentRole.IncidentCommander]).toBe("U-COMMANDER-ORIGINAL");

    const investigation = await deps.investigationService.findPrimaryInvestigation("T1", second.incidentId!);
    expect(investigation?.trigger.id).toBe(originalTrigger.id);
    expect(investigation?.trigger.payload).toEqual({ eventId: "PD-EVENT-ORIGINAL" });
  });

  it("resumes from a fresh workflow instance (process restart) without duplicating", async () => {
    deps.coordinator.failNextAttach = true;

    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(first.incidentId).toBeDefined();
    expect(first.channelId).toBeDefined();

    // Simulate a new process: new workflow object, same durable stores.
    const restarted = createWorkflow(deps, deps.workflowRepo, "worker-2");
    const second = await restarted.provision(baseParams({ slackClient }));

    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBe(first.channelId);
    expect(second.investigationId).toBeDefined();

    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(slackClient.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
  });

  it("returns IN_PROGRESS while another worker holds the lease, then resumes after expiry", async () => {
    deps.investigationRepo.failNextCreate = true;
    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");

    const record = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(record).not.toBeNull();

    // Another worker holds an unexpired lease.
    const held = await deps.leaseStore.acquire(record!.id, "other-worker", 60_000);
    expect(held).not.toBeNull();

    const blocked = await workflow.provision(baseParams({ slackClient }));
    expect(blocked.status).toBe("IN_PROGRESS");
    expect(blocked.success).toBe(false);
    expect(blocked.retryable).toBe(true);
    expect(blocked.incidentId).toBe(first.incidentId);

    // Lease expires (worker crash); the next attempt recovers it.
    deps.leaseStore.expire(record!.id);
    const recovered = await workflow.provision(baseParams({ slackClient }));
    expect(recovered.status).toBe("COMPLETED");
    expect(recovered.idempotentHit).toBe(true);
    expect(recovered.incidentId).toBe(first.incidentId);
    expect(recovered.channelId).toBe(first.channelId);
  });

  it("reconciles a channel created before a crash without creating a duplicate", async () => {
    const failingRepo = new FailingUpdateRepo(deps.workflowRepo);
    // Drop the write that would persist the new channel ID and the failure-state
    // write, then leave the execution lease held as if the process died.
    failingRepo.writesToDrop = 2;
    failingRepo.crashMode = true;
    const crashing = createWorkflow(
      deps,
      failingRepo,
      "worker-crash",
      new CrashingLeaseStore(deps.leaseStore),
    );

    const first = await crashing.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(slackClient.createCalls).toBe(1);

    const persisted = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(persisted).not.toBeNull();
    // Channel name was persisted before the API call; the channel ID was not.
    expect(persisted?.channelName).toBeDefined();
    expect(persisted?.channelId).toBeUndefined();

    // Expire the abandoned lease as MongoDB would after the configured TTL.
    deps.leaseStore.expire(persisted!.id);

    // New process: list-based reconciliation adopts the existing channel.
    const restarted = createWorkflow(deps, deps.workflowRepo, "worker-2");
    const second = await restarted.provision(baseParams({ slackClient }));

    expect(second.status).toBe("COMPLETED");
    expect(second.channelId).toBe(slackClient.created[0]?.id);
    expect(slackClient.createCalls).toBe(1); // no duplicate channel
    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
  });

  it("recovers when Slack created the deterministic channel but the create response was lost before topic tagging", async () => {
    slackClient.conversations.create = async (args: { name: string }) => {
      slackClient.createCalls += 1;
      const channel = { id: "C-CREATED-BEFORE-RESPONSE-LOSS", name: args.name };
      // Slack persisted the channel, but the API response was lost before the
      // workflow could tag its topic or persist the channel ID.
      slackClient.created.push(channel);
      throw new Error("simulated connection loss after Slack committed channel creation");
    };

    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(first.channelId).toBeUndefined();

    const second = await workflow.provision(baseParams({ slackClient }));
    expect(second.status).toBe("COMPLETED");
    expect(second.channelId).toBe("C-CREATED-BEFORE-RESPONSE-LOSS");
    expect(slackClient.createCalls).toBe(1);
    expect(slackClient.created[0]?.topic).toContain("[runbookai:incident=");
  });

  it("does not adopt a same-name Slack channel already marked for another RunbookAI incident", async () => {
    slackClient.conversations.create = async (args: { name: string }) => {
      slackClient.createCalls += 1;
      slackClient.created.push({
        id: "C-FOREIGN",
        name: args.name,
        topic: "[runbookai:incident=inc-other;workflow=wf_deadbeefdeadbeef] Owned by another incident",
      });
      throw new Error("name_taken");
    };

    const result = await workflow.provision(baseParams({ slackClient }));

    expect(result.status).toBe("RETRYABLE");
    expect(result.error).toContain("ownership could not be verified");
    expect(result.channelId).toBeUndefined();
    const incident = await deps.coordinator.get(result.incidentId!);
    expect(incident?.channelId).toBeNull();
    expect(slackClient.createCalls).toBe(1);
  });

  it("does not retry a terminal FAILED operation with the same key", async () => {
    deps.coordinator.attachChannel = async () => {
      throw new IncidentChannelConflictError("C-other", "incident-other");
    };

    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("FAILED");
    expect(first.success).toBe(false);
    expect(first.retryable).toBe(false);

    const record = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(record?.status).toBe("FAILED");

    const declareCallsBeforeRetry = deps.coordinator.declareCalls;
    const retry = await workflow.provision(baseParams({ slackClient }));
    expect(retry.status).toBe("FAILED");
    expect(retry.idempotentHit).toBe(true);
    expect(deps.coordinator.declareCalls).toBe(declareCallsBeforeRetry);
    expect(deps.coordinator.incidentCount()).toBe(1);
  });

  it("reuses an investigation created before a crash instead of creating a second one", async () => {
    const crashingRepo = new DropInvestigationPersistRepo(deps.workflowRepo);
    const crashing = createWorkflow(deps, crashingRepo, "worker-crash");

    const first = await crashing.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(first.incidentId).toBeDefined();
    // The investigation exists durably, but its ID never reached the workflow.
    expect(first.investigationId).toBeUndefined();
    expect(deps.investigationRepo.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);

    const restarted = createWorkflow(deps, deps.workflowRepo, "worker-2");
    const second = await restarted.provision(baseParams({ slackClient }));

    expect(second.status).toBe("COMPLETED");
    expect(second.investigationId).toBeDefined();
    // Reconciled via incidentId; never created a duplicate.
    expect(deps.investigationRepo.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(slackClient.createCalls).toBe(1);
  });

  it("resumes after a hard crash that never released its lease", async () => {
    const crashingLease = new CrashingLeaseStore(deps.leaseStore);
    const crashingRepo = new FailingUpdateRepo(deps.workflowRepo);
    crashingRepo.writesToDrop = 1;
    crashingRepo.crashMode = true;
    const crashing = createWorkflow(deps, crashingRepo, "worker-crash", crashingLease);

    const first = await crashing.provision(baseParams({ slackClient }));
    expect(first.status).toBe("RETRYABLE");
    expect(first.incidentId).toBeDefined();
    // The channel was created in Slack but its ID never reached durable state.
    expect(first.channelId).toBeUndefined();
    expect(slackClient.createCalls).toBe(1);

    // The dead worker's lease is still held until its TTL expires.
    const record = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(record).not.toBeNull();
    const blocked = await workflow.provision(baseParams({ slackClient }));
    expect(blocked.status).toBe("IN_PROGRESS");
    expect(blocked.success).toBe(false);

    // Lease TTL expires; a fresh process takes over with a higher fence token.
    deps.leaseStore.expire(record!.id);
    const restarted = createWorkflow(deps, deps.workflowRepo, "worker-2");
    const second = await restarted.provision(baseParams({ slackClient }));

    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.channelId).toBe(slackClient.created[0]?.id);

    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(slackClient.createCalls).toBe(1); // reconciled, never re-created
    expect(deps.investigationRepo.count()).toBe(1);
  });

  it("rejects a stale worker's state write with lease fencing", async () => {
    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("COMPLETED");

    const record = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(record).not.toBeNull();

    // A newer worker takes the lease and binds its token.
    const newer = await deps.leaseStore.acquire(record!.id, "new-worker", 60_000);
    expect(newer).not.toBeNull();
    await deps.workflowRepo.bindLease(record!.id, newer!.token);

    const staleState: ProvisioningWorkflowState = {
      ...record!,
      status: "FAILED",
      version: record!.version + 1,
    };

    await expect(
      deps.workflowRepo.update(staleState, { leaseToken: newer!.token - 1 }),
    ).rejects.toBeInstanceOf(WorkflowVersionConflictError);

    // The current lease holder can still write.
    const accepted = await deps.workflowRepo.update(staleState, { leaseToken: newer!.token });
    expect(accepted.status).toBe("FAILED");
  });

  it("returns a typed CONFLICT for the same key with a different payload", async () => {
    const first = await workflow.provision(baseParams({ slackClient }));
    expect(first.status).toBe("COMPLETED");

    const conflicting = await workflow.provision(
      baseParams({ slackClient, title: "Different incident", description: "Different payload" }),
    );

    expect(conflicting.status).toBe("CONFLICT");
    expect(conflicting.success).toBe(false);
    expect(conflicting.error).toContain("different payload");
    expect(conflicting.incidentId).toBe(first.incidentId);

    expect(slackClient.createCalls).toBe(1);
    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);
  });

  it("creates separate operations for different keys", async () => {
    const first = await workflow.provision(baseParams({ slackClient, idempotencyKey: "key-a" }));
    const second = await workflow.provision(baseParams({ slackClient, idempotencyKey: "key-b" }));

    expect(first.status).toBe("COMPLETED");
    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(false);
    expect(second.incidentId).not.toBe(first.incidentId);

    expect(deps.coordinator.incidentCount()).toBe(2);
    expect(slackClient.createCalls).toBe(2);
    expect(deps.investigationRepo.count()).toBe(2);
  });

  it("coalesces concurrent duplicate requests into one operation", async () => {
    const [a, b] = await Promise.all([
      workflow.provision(baseParams({ slackClient })),
      workflow.provision(baseParams({ slackClient })),
    ]);

    expect([a.status, b.status].filter((status) => status === "COMPLETED").length).toBeGreaterThanOrEqual(1);
    for (const result of [a, b]) {
      expect(["COMPLETED", "IN_PROGRESS"]).toContain(result.status);
    }

    expect(deps.coordinator.incidentCount()).toBe(1);
    expect(slackClient.createCalls).toBe(1);
    expect(deps.investigationRepo.count()).toBe(1);

    const record = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(record?.status).toBe("COMPLETED");
    for (const incidentId of [a.incidentId, b.incidentId]) {
      if (incidentId) expect(incidentId).toBe(record?.incidentId);
    }
  });

  it("checks authorization before creating a logical record", async () => {
    await expect(
      workflow.provision(baseParams({ actor: "U-unknown", reporterId: "U-unknown", slackClient })),
    ).rejects.toThrow("Membership level");

    expect(await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123")).toBeNull();
  });

  it("provisions without Slack (REST-style) and stays idempotent", async () => {
    const first = await workflow.provision(baseParams());
    expect(first.status).toBe("COMPLETED");
    expect(first.channelId).toBeUndefined();
    expect(first.investigationId).toBeDefined();

    const second = await workflow.provision(baseParams());
    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(deps.coordinator.declareCalls).toBe(1);
  });

  it("treats invite failures as non-fatal", async () => {
    slackClient.conversations.invite = async () => {
      throw new Error("Slack API error: invite failed");
    };

    const result = await workflow.provision(baseParams({ slackClient }));
    expect(result.status).toBe("COMPLETED");
    expect(result.channelId).toBeDefined();
  });

  it("keeps provisioning retryable when external identity linking fails, then resumes the identity stage", async () => {
    const link = deps.coordinator.linkExternalIdentity.bind(deps.coordinator);
    let calls = 0;
    deps.coordinator.linkExternalIdentity = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("External identity service unavailable");
      return link(...args);
    };

    const params = baseParams({ slackClient, externalIdentities: new Map([["pagerduty", "PD-1"]]) });
    const first = await workflow.provision(params);
    expect(first.status).toBe("RETRYABLE");
    expect(first.success).toBe(false);
    expect(first.failedStage).toBe("EXTERNAL_IDENTITIES");
    expect(first.incidentId).toBeDefined();
    expect(first.investigationId).toBeDefined();

    const failed = await deps.workflowRepo.findByIdempotencyKey("T1", "idem-123");
    expect(failed?.status).toBe("RETRYABLE");
    expect(failed?.failedStage).toBe("EXTERNAL_IDENTITIES");

    const second = await workflow.provision(params);
    expect(second.status).toBe("COMPLETED");
    expect(second.idempotentHit).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.investigationId).toBe(first.investigationId);
    expect(calls).toBe(2);

    const incident = await deps.coordinator.get(first.incidentId!);
    expect(incident?.externalIdentities).toHaveLength(1);
    expect(incident?.externalIdentities[0]).toMatchObject({
      provider: "pagerduty",
      providerAccountId: "default",
      externalIncidentId: "PD-1",
    });
  });

  it("computes a deterministic fingerprint independent of map insertion order", () => {
    const a = computeProvisioningFingerprint(
      baseParams({
        title: "  Database   outage ",
        externalIdentities: new Map([
          ["zenduty", "ZD-1"],
          ["pagerduty", "PD-1"],
        ]),
      }),
    );
    const b = computeProvisioningFingerprint(
      baseParams({
        title: "Database outage",
        externalIdentities: new Map([
          ["pagerduty", "PD-1"],
          ["zenduty", "ZD-1"],
        ]),
      }),
    );

    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });
});
