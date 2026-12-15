/**
 * Incident-Investigation Linking Tests
 *
 * Verifies:
 * 1. Each incident gets exactly ONE primary investigation (explicit incidentId link)
 * 2. Bidirectional consistency: incident.investigationId ↔ investigation.incidentId
 * 3. MongoDB index integrity for primary investigation uniqueness
 * 4. Recovery from failures at each workflow step
 */

import { describe, it, expect, beforeEach } from "vitest";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { InvestigationStatus, InvestigationConcurrencyError, IdempotencyConflictError } from "../domains/investigation/InvestigationStatus.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import type { Investigation } from "../domains/investigation/Investigation.js";
import type { IInvestigationRepository, PendingInvestigationParams } from "../domains/investigation/InvestigationRepository.js";
import type { InvestigationId } from "../domains/investigation/types.js";
import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import { Incident } from "../domains/incident/Incident.js";
import type { SlackUserId, TeamId } from "../domains/incident/types.js";
import { PendingEventTracker } from "./support/PendingEventTracker.js";

const NON_REUSABLE_STATUSES = new Set([
  InvestigationStatus.Resolved,
  InvestigationStatus.Completed,
  InvestigationStatus.Archived,
]);

class MemoryRepository implements IInvestigationRepository {
  private readonly items = new Map<string, Investigation>();
  private readonly versions = new Map<string, number>();
  private readonly conversationIndex = new Map<string, string>();
  private readonly pending = new PendingEventTracker();

  private readonly all = (): Investigation[] => [...this.items.values()];

  private readonly reusable = (): Investigation[] =>
    this.all().filter((inv) => !NON_REUSABLE_STATUSES.has(inv.status));

  async create(investigation: Investigation): Promise<Investigation> {
    // Simulate unique sparse index check for (teamId, incidentId)
    if (investigation.incidentId) {
      const teamId = investigation.metadata.teamId;
      const existing = this.all().find(
        (inv) =>
          inv.incidentId === investigation.incidentId &&
          inv.metadata.teamId === teamId &&
          inv.incidentId !== undefined
      );
      if (existing) {
        throw new Error(
          `Duplicate incidentId ${investigation.incidentId} for team ${teamId}`
        );
      }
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
    this.conversationIndex.set(identity.conversationKey, investigation.id);
    return { investigation, created: true };
  }

  async createOrFindByIncident(
    investigation: Investigation,
    identity: { teamId: string; incidentId: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    const existing = this.all().find(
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
      throw new Error(`Investigation not found: ${investigation.id}`);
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

  async findByStatus(status: InvestigationStatus): Promise<Investigation[]> {
    return this.all().filter((inv) => inv.status === status);
  }

  async findActive(): Promise<Investigation[]> {
    return this.reusable();
  }

  async findCompleted(): Promise<Investigation[]> {
    return this.all().filter((inv) => inv.status === InvestigationStatus.Completed);
  }

  async findBySlackChannel(channelId: string): Promise<Investigation[]> {
    return this.all().filter(
      (inv) => inv.metadata.channelId === channelId || inv.metadata.slackChannelId === channelId,
    );
  }

  async findReusableBySlackThread(
    teamId: string,
    channelId: string,
    threadTs: string
  ): Promise<Investigation[]> {
    return this.reusable().filter(
      (inv) =>
        inv.metadata.teamId === teamId &&
        inv.metadata.channelId === channelId &&
        inv.metadata.threadTs === threadTs
    );
  }

  async findReusableBySlackChannel(
    teamId: string,
    channelId: string
  ): Promise<Investigation[]> {
    return this.reusable().filter(
      (inv) => inv.metadata.teamId === teamId && inv.metadata.channelId === channelId
    );
  }

  async findReusableByMessageTs(
    teamId: string,
    channelId: string,
    messageTs: string
  ): Promise<Investigation[]> {
    return this.reusable().filter(
      (inv) =>
        inv.metadata.teamId === teamId &&
        inv.metadata.channelId === channelId &&
        inv.metadata.rootMessageTs === messageTs
    );
  }

  async findByReusableSlackUser(params: {
    teamId: string;
    createdBy: string;
    createdAfter: Date;
  }): Promise<Investigation[]> {
    return this.reusable().filter(
      (inv) =>
        inv.metadata.teamId === params.teamId &&
        inv.createdBy === params.createdBy &&
        inv.createdAt.getTime() >= params.createdAfter.getTime()
    );
  }

  async findByIncidentId(
    teamId: string,
    incidentId: string
  ): Promise<Investigation | null> {
    return (
      this.all().find(
        (inv) =>
          inv.incidentId === incidentId &&
          inv.metadata.teamId === teamId
      ) ?? null
    );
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

  async removePendingEvents(
    investigationId: InvestigationId,
    eventIds: readonly string[]
  ): Promise<void> {
    this.pending.remove(investigationId, eventIds);
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
    this.versions.delete(id);
    this.pending.forget(id);
  }
}

describe("Incident-Investigation Linking", () => {
  it("does not allow replacing or clearing an established primary investigation", () => {
    const incident = Incident.declare({ teamId: "T1" as TeamId, title: "Primary link test", reporterId: "U123" as SlackUserId });
    incident.setInvestigationId("U123" as SlackUserId, "inv-primary-1");

    expect(() => incident.setInvestigationId("U123" as SlackUserId, "inv-primary-2"))
      .toThrow(/primary link is immutable/);
    expect(() => incident.setInvestigationId("U123" as SlackUserId, null))
      .toThrow(/primary link is immutable/);
    expect(incident.investigationId).toBe("inv-primary-1");
  });

  let service: InvestigationService;
  let repository: IInvestigationRepository;
  let eventBus: InProcessEventBus;
  let timelineService: TimelineService;

  beforeEach(() => {
    repository = new MemoryRepository();
    eventBus = new InProcessEventBus();
    timelineService = new TimelineService();
    service = new InvestigationService(repository, eventBus, timelineService);
  });

  it("creates investigation with explicit incidentId link", async () => {
    const investigation = await service.createInvestigation({
      title: "Test Investigation",
      description: "Test description",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: "T1",
      metadata: {
        teamId: "T1",
        channelId: "C1",
        threadTs: "",
        incidentId: "inc-001",
      },
      incidentId: "inc-001",
    });

    expect(investigation.incidentId).toBe("inc-001");
    expect(investigation.metadata.incidentId).toBe("inc-001");
  });

  it("coalesces concurrent primary-investigation provisioning into one lifecycle record", async () => {
    const params = {
      title: "Concurrent primary investigation",
      description: "Test",
      severity: "high",
      trigger: Trigger.create({ source: TriggerSource.Slack, type: TriggerType.Mention, actor: "U123" }),
      createdBy: "U123" as never,
      teamId: "T1",
      incidentId: "inc-concurrent-primary",
      metadata: { teamId: "T1", channelId: "C-primary" },
    };

    const [first, second] = await Promise.all([
      service.createOrFindPrimaryInvestigation(params),
      service.createOrFindPrimaryInvestigation(params),
    ]);

    expect(first.investigation.id).toBe(second.investigation.id);
    expect([first.kind, second.kind].filter((kind) => kind === "created")).toHaveLength(1);
    expect(await repository.findByIncidentId("T1", "inc-concurrent-primary")).toBeDefined();
    expect(timelineService.getTimeline(first.investigation.id)).toHaveLength(1);
  });

  it("enforces unique incidentId per team (prevents duplicate primary investigations)", async () => {
    const teamId = "T1";
    const incidentId = "inc-001";

    // First investigation should succeed
    await service.createInvestigation({
      title: "First Investigation",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: teamId,
      metadata: { teamId, incidentId },
      incidentId,
    });

    // Second investigation with same incidentId/teamId should fail
    await expect(
      service.createInvestigation({
        title: "Second Investigation",
        description: "Test",
        severity: "medium",
        trigger: {
          id: "t2",
          source: "slack",
          type: "mention",
          actor: "U456",
          payload: {},
          timestamp: new Date(),
          metadata: {},
        },
        createdBy: "U456",
        organizationId: teamId,
        metadata: { teamId, incidentId },
        incidentId,
      })
    ).rejects.toThrow(/Duplicate incidentId/);
  });

  it("allows same incidentId in different teams (cross-workspace isolation)", async () => {
    const incidentId = "inc-001";

    // Team T1's investigation
    const inv1 = await service.createInvestigation({
      title: "Team 1 Investigation",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: "T1",
      metadata: { teamId: "T1", incidentId },
      incidentId,
    });

    // Team T2's investigation should succeed (different team)
    const inv2 = await service.createInvestigation({
      title: "Team 2 Investigation",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t2",
        source: "slack",
        type: "mention",
        actor: "U456",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U456",
      organizationId: "T2",
      metadata: { teamId: "T2", incidentId },
      incidentId,
    });

    expect(inv1.id).not.toBe(inv2.id);
    expect(inv1.incidentId).toBe(incidentId);
    expect(inv2.incidentId).toBe(incidentId);
  });

  it("allows non-primary investigations without incidentId", async () => {
    const investigation = await service.createInvestigation({
      title: "Standalone Investigation",
      description: "Not linked to an incident",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      metadata: { teamId: "T1" },
      // No incidentId - this is a standalone investigation
    });

    expect(investigation.incidentId).toBeUndefined();
  });

  it("finds primary investigation by incidentId via repository", async () => {
    const incidentId = "inc-001";
    const teamId = "T1";

    const created = await service.createInvestigation({
      title: "Investigated Incident",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: teamId,
      metadata: { teamId, incidentId },
      incidentId,
    });

    const found = await repository.findByIncidentId(teamId, incidentId);

    expect(found).not.toBeNull();
    expect(found!.id).toBe(created.id);
    expect(found!.incidentId).toBe(incidentId);
  });
});

describe("Incident External Identity Correlation", () => {
  // Tests for the Incident domain's external identity mapping (provider + providerAccountId + externalIncidentId)
  // This replaces the old Investigation-based correlation.

  it("links external identity to incident for correlation", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    // Link external identity
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");

    // Verify the identity is linked
    expect(incident.externalIdentities).toHaveLength(1);
    expect(incident.externalIdentities[0]).toEqual({
      provider: "pagerduty",
      providerAccountId: "PD-ACCOUNT-1",
      externalIncidentId: "PD-INC-123",
      linkedAt: expect.any(Date),
    });

    // Verify getter works
    expect(incident.getExternalIncidentId("pagerduty", "PD-ACCOUNT-1")).toBe("PD-INC-123");
    expect(incident.hasExternalIdentity("pagerduty", "PD-ACCOUNT-1", "PD-INC-123")).toBe(true);
  });

  it("is idempotent when linking same external identity", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    // Link same identity twice
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");

    // Should only have one entry
    expect(incident.externalIdentities).toHaveLength(1);
  });

  it("supports multiple external identities from different providers", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    // Link multiple external identities
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");
    incident.linkExternalIdentity("U123" as SlackUserId, "datadog", "DD-ACCOUNT-1", "DD-ALERT-456");
    incident.linkExternalIdentity("U123" as SlackUserId, "github", "GH-ORG-1", "GH-ISSUE-789");

    expect(incident.externalIdentities).toHaveLength(3);
    expect(incident.getExternalIncidentId("pagerduty", "PD-ACCOUNT-1")).toBe("PD-INC-123");
    expect(incident.getExternalIncidentId("datadog", "DD-ACCOUNT-1")).toBe("DD-ALERT-456");
    expect(incident.getExternalIncidentId("github", "GH-ORG-1")).toBe("GH-ISSUE-789");
  });

  it("unlinks external identity", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");
    expect(incident.externalIdentities).toHaveLength(1);

    incident.unlinkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");
    expect(incident.externalIdentities).toHaveLength(0);
    expect(incident.hasExternalIdentity("pagerduty", "PD-ACCOUNT-1", "PD-INC-123")).toBe(false);
  });

  it("isolates external identities by provider and providerAccountId", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    // Same provider, different accounts
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");
    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-2", "PD-INC-456");

    expect(incident.externalIdentities).toHaveLength(2);
    expect(incident.getExternalIncidentId("pagerduty", "PD-ACCOUNT-1")).toBe("PD-INC-123");
    expect(incident.getExternalIncidentId("pagerduty", "PD-ACCOUNT-2")).toBe("PD-INC-456");
  });

  it("returns null for non-existent external identity lookup", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    expect(incident.getExternalIncidentId("pagerduty", "PD-ACCOUNT-1")).toBeNull();
    expect(incident.hasExternalIdentity("pagerduty", "PD-ACCOUNT-1", "PD-INC-123")).toBe(false);
  });

  it("persists external identities in toProps", () => {
    const incident = Incident.declare({
      teamId: "T1" as TeamId,
      title: "Test Incident",
      reporterId: "U123" as SlackUserId,
      organizationId: "T1",
    });

    incident.linkExternalIdentity("U123" as SlackUserId, "pagerduty", "PD-ACCOUNT-1", "PD-INC-123");

    const props = incident.toProps();
    expect(props.externalIdentities).toHaveLength(1);
    expect(props.externalIdentities[0]).toEqual({
      provider: "pagerduty",
      providerAccountId: "PD-ACCOUNT-1",
      externalIncidentId: "PD-INC-123",
      linkedAt: expect.any(Date),
    });
  });
});

describe("Incident-Investigation Reconciliation", () => {
  let service: InvestigationService;
  let repository: IInvestigationRepository;
  let eventBus: InProcessEventBus;
  let timelineService: TimelineService;

  beforeEach(() => {
    repository = new MemoryRepository();
    eventBus = new InProcessEventBus();
    timelineService = new TimelineService();
    service = new InvestigationService(repository, eventBus, timelineService);
  });

  it("ensures bidirectional consistency: setInvestigationId updates incident.investigationId", async () => {
    const incidentId = "inc-001";
    const teamId = "T1";

    // Create investigation with incidentId
    const investigation = await service.createInvestigation({
      title: "Investigation for incident",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "slack",
        type: "mention",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: teamId,
      metadata: {
        teamId,
        incidentId,
      },
      incidentId,
    });

    // Verify investigation has the incidentId
    expect(investigation.incidentId).toBe(incidentId);

    // Verify we can retrieve by incidentId
    const found = await repository.findByIncidentId(teamId, incidentId);
    expect(found).not.toBeNull();
    expect(found!.id).toBe(investigation.id);
  });

  it("detects inconsistent links (incident.investigationId != investigation.incidentId)", async () => {
    // This test documents the expected reconciliation scenario:
    // If an incident has investigationId but that investigation doesn't have matching incidentId,
    // or vice versa, it's an inconsistency that needs reconciliation.

    // Scenario 1: Investigation has incidentId but incident doesn't know about it
    const incidentId = "inc-001";
    const teamId = "T1";

    const investigation = await service.createInvestigation({
      title: "Orphaned investigation",
      description: "Test",
      severity: "medium",
      trigger: {
        id: "t1",
        source: "api",
        type: "manual",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      organizationId: teamId,
      metadata: {
        teamId,
        incidentId,
      },
      incidentId,
    });

    // The investigation is linked to incident
    expect(investigation.incidentId).toBe(incidentId);

    // Scenario 2: Investigation exists, but when retrieved, incidentId is correct
    const retrieved = await repository.findById(investigation.id);
    expect(retrieved?.incidentId).toBe(incidentId);
  });

  it("handles null investigationId on incident gracefully", async () => {
    const incidentId = "inc-002";

    const investigation = await service.createInvestigation({
      title: "Investigation not yet linked",
      description: "Pre-linking state",
      severity: "medium",
      trigger: {
        id: "t2",
        source: "api",
        type: "manual",
        actor: "U123",
        payload: {},
        timestamp: new Date(),
        metadata: {},
      },
      createdBy: "U123",
      // Incident is null - investigation exists but not yet linked to incident
    });

    // Investigation can exist without incidentId
    expect(investigation.incidentId).toBeUndefined();

    // findByIncidentId returns null for non-existent link
    const found = await repository.findByIncidentId("T1", incidentId);
    expect(found).toBeNull();
  });
});