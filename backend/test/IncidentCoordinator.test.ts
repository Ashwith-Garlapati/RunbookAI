/**
 * IncidentCoordinator tests: idempotent declare, authz, team isolation.
 */

import { describe, it, expect } from "vitest";

import { Incident } from "../domains/incident/Incident.js";
import { IncidentStatus } from "../domains/incident/IncidentStatus.js";
import { IncidentSeverity } from "../domains/incident/IncidentSeverity.js";
import { IncidentCoordinator } from "../domains/incident/IncidentCoordinator.js";
import { IncidentBus } from "../domains/incident/IncidentBus.js";
import type {
  IIncidentRepository,
  IIdempotencyStore,
  IMembershipResolver,
} from "../domains/incident/IncidentRepository.js";
import { MembershipLevel } from "../domains/incident/IncidentRoles.js";

class FakeRepo implements IIncidentRepository {
  readonly store = new Map<string, Incident>();
  readonly byKey = new Map<string, Incident>();
  readonly externalIdentities = new Map<string, string>();
  externalLinkCalls = 0;
  externalLookupCalls = 0;
  externalUnlinkCalls = 0;
  failNextUpdate = false;

  /** Shallow clone with correct prototype; copy mutable array fields to mirror Mongo snapshot semantics. */
  private _clone(i: Incident): Incident {
    const cloned = Object.assign(Object.create(Object.getPrototypeOf(i)), i);
    if (i.externalIdentities) {
      cloned.externalIdentities = i.externalIdentities.map((e) => ({ ...e }));
    }
    return cloned;
  }

  async create(i: Incident): Promise<Incident> {
    this.store.set(i.id, this._clone(i));
    return i;
  }
  async update(i: Incident): Promise<Incident> {
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      throw new Error("simulated incident persistence failure");
    }
    this.store.set(i.id, this._clone(i));
    return i;
  }
  async findById(id: string): Promise<Incident | null> {
    const stored = this.store.get(id);
    return stored ? this._clone(stored) : null;
  }
  async findByTeamAndChannel(teamId: string, channelId: string): Promise<Incident | null> {
    for (const i of this.store.values()) {
      if (i.teamId === teamId && i.channelId === channelId) return i;
    }
    return null;
  }
  async findByIdempotencyKey(teamId: string, key: string): Promise<Incident | null> {
    return this.byKey.get(`${teamId}:${key}`) ?? null;
  }
  async findOpenByTeam(teamId: string): Promise<Incident[]> {
    return [...this.store.values()].filter((i) => i.teamId === teamId);
  }
  async listByTeam(teamId: string): Promise<Incident[]> {
    return [...this.store.values()].filter((i) => i.teamId === teamId);
  }
  async linkIdempotencyKey(incidentId: string, key: string): Promise<void> {
    const i = this.store.get(incidentId);
    if (i) this.byKey.set(`${i.teamId}:${key}`, i);
  }
  private externalKey(teamId: string, provider: string, accountId: string, externalId: string): string {
    return `${teamId}:${provider}:${accountId}:${externalId}`;
  }
  async linkExternalIdentity(params: {
    teamId: string; provider: string; providerAccountId: string; externalIncidentId: string; internalIncidentId: string;
  }): Promise<{ kind: "linked" | "already_linked" | "conflict"; incidentId: string; existingInternalIncidentId?: string }> {
    this.externalLinkCalls += 1;
    const key = this.externalKey(params.teamId, params.provider, params.providerAccountId, params.externalIncidentId);
    const owner = this.externalIdentities.get(key);
    if (owner && owner !== params.internalIncidentId) {
      return { kind: "conflict", incidentId: params.internalIncidentId, existingInternalIncidentId: owner };
    }
    if (owner) return { kind: "already_linked", incidentId: params.internalIncidentId };
    this.externalIdentities.set(key, params.internalIncidentId);
    return { kind: "linked", incidentId: params.internalIncidentId };
  }
  async unlinkExternalIdentity(params: {
    teamId: string; provider: string; providerAccountId: string; externalIncidentId: string; internalIncidentId: string;
  }): Promise<boolean> {
    this.externalUnlinkCalls += 1;
    const key = this.externalKey(params.teamId, params.provider, params.providerAccountId, params.externalIncidentId);
    if (this.externalIdentities.get(key) !== params.internalIncidentId) return false;
    this.externalIdentities.delete(key);
    return true;
  }
  async findIncidentByExternalIdentity(params: {
    teamId: string; provider: string; providerAccountId: string; externalIncidentId: string;
  }): Promise<string | null> {
    this.externalLookupCalls += 1;
    return this.externalIdentities.get(this.externalKey(params.teamId, params.provider, params.providerAccountId, params.externalIncidentId)) ?? null;
  }
  async listExternalIdentities(): Promise<Array<{ provider: string; providerAccountId: string; externalIncidentId: string; linkedAt: Date; metadata: Record<string, unknown> }>> {
    return [];
  }
}

class FakeIdempotency implements IIdempotencyStore {
  readonly keys = new Set<string>();
  async claim(teamId: string, key: string): Promise<boolean> {
    const k = `${teamId}:${key}`;
    if (this.keys.has(k)) return false;
    this.keys.add(k);
    return true;
  }
  async release(teamId: string, key: string): Promise<void> {
    this.keys.delete(`${teamId}:${key}`);
  }
}

const membership: IMembershipResolver = {
  resolveLevel: async (_team, user) => (user === "U_cmd" ? MembershipLevel.Commander : MembershipLevel.Member),
};

function setup() {
  const repo = new FakeRepo();
  const bus = new IncidentBus();
  const published: string[] = [];
  const idempotency = new FakeIdempotency();
  bus.subscribe("*", { handle: async (e) => void published.push(e.eventType) });
  const coord = new IncidentCoordinator(repo, bus, idempotency, membership);
  return { repo, coord, published, idempotency };
}

describe("IncidentCoordinator", () => {
  it("declares idempotently on the same key", async () => {
    const { coord, repo } = setup();
    const a = await coord.declare({
      teamId: "T1",
      title: "db down",
      reporterId: "U1",
      idempotencyKey: "k-1",
      correlationId: "c-1",
    });
    const b = await coord.declare({
      teamId: "T1",
      title: "db down",
      reporterId: "U1",
      idempotencyKey: "k-1",
      correlationId: "c-2",
    });
    expect(a.id).toBe(b.id);
    expect(repo.store.size).toBe(1);
  });

  it("allows the trusted provisioning link for a Member while keeping manual linking protected", async () => {
    const { coord } = setup();
    const incident = await coord.declare({
      teamId: "T1",
      title: "member-reported outage",
      reporterId: "U1",
      correlationId: "member-primary-link",
    });
    const memberContext = { teamId: "T1", actor: "U1", correlationId: "member-primary-link" };

    await expect(coord.setInvestigationId(memberContext, incident.id, "inv-manual"))
      .rejects.toThrow(/may not perform/);

    const linked = await coord.setPrimaryInvestigationIdFromProvisioning(
      memberContext,
      incident.id,
      "inv-primary",
    );
    expect(linked.investigationId).toBe("inv-primary");

    await expect(
      coord.setPrimaryInvestigationIdFromProvisioning(
        { teamId: "T2", actor: "U1", correlationId: "wrong-team" },
        incident.id,
        "inv-foreign",
      ),
    ).rejects.toThrow(/different team/);
  });

  it("enforces authorization on resolve", async () => {
    const { coord } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });
    await expect(
      coord.resolve({ teamId: "T1", actor: "U1", correlationId: "c" }, inc.id, { summary: "fixed" }),
    ).rejects.toThrow(/may not perform/);
    const resolved = await coord.resolve({ teamId: "T1", actor: "U_cmd", correlationId: "c" }, inc.id, {
      summary: "fixed",
    });
    expect(resolved.status).toBe(IncidentStatus.Resolved);
  });

  it("authorizes before claiming an idempotency key", async () => {
    const { coord, repo, idempotency } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });

    await expect(
      coord.linkChannel(
        { teamId: "T1", actor: "U1", correlationId: "c", idempotencyKey: "shared-key" as never },
        inc.id,
        "C2",
        "incident-two",
      ),
    ).rejects.toThrow(/may not perform/);

    expect(idempotency.keys.has("T1:link_channel:shared-key")).toBe(false);
    expect((await coord.linkChannel(
      { teamId: "T1", actor: "U_cmd", correlationId: "c", idempotencyKey: "shared-key" as never },
      inc.id,
      "C2",
      "incident-two",
    )).channelId).toBe("C2");
  });

  it("compensates a newly-created external identity mapping when incident persistence fails", async () => {
    const { coord, repo, idempotency } = setup();
    const incident = await coord.declare({
      teamId: "T1",
      title: "database outage",
      reporterId: "U1",
      defaultCommanderId: "U_cmd",
      correlationId: "declare-compensation",
    });
    repo.failNextUpdate = true;

    await expect(
      coord.linkExternalIdentity(
        { teamId: "T1", actor: "U_cmd", correlationId: "link-compensation", idempotencyKey: "map-fail" as never },
        incident.id,
        "pagerduty",
        "account-1",
        "PD-INC-1",
      ),
    ).rejects.toThrow("simulated incident persistence failure");

    expect(repo.externalIdentities.size).toBe(0);
    expect(repo.externalUnlinkCalls).toBe(1);
    expect(idempotency.keys.has("T1:link_external_identity:map-fail")).toBe(false);
  });

  it("repairs an existing external mapping even when a prior generic key is already claimed", async () => {
    const { coord, repo, idempotency } = setup();
    const incident = await coord.declare({
      teamId: "T1",
      title: "database outage",
      reporterId: "U1",
      defaultCommanderId: "U_cmd",
      correlationId: "declare-repair",
    });
    repo.externalIdentities.set("T1:pagerduty:account-1:PD-REPAIR", incident.id);
    idempotency.keys.add("T1:link_external_identity:stale-link-key");

    const repaired = await coord.linkExternalIdentity(
      {
        teamId: "T1",
        actor: "U_cmd",
        correlationId: "repair-link",
        idempotencyKey: "stale-link-key" as never,
      },
      incident.id,
      "pagerduty",
      "account-1",
      "PD-REPAIR",
    );

    expect(repaired.hasExternalIdentity("pagerduty", "account-1", "PD-REPAIR")).toBe(true);
    // The mapping's compound unique key is the idempotency mechanism; the
    // generic mutation key does not block crash recovery.
    expect(idempotency.keys.has("T1:link_external_identity:stale-link-key")).toBe(true);
  });

  it("finishes external unlink recovery even when a prior generic key is already claimed", async () => {
    const { coord, repo, idempotency } = setup();
    const incident = await coord.declare({
      teamId: "T1",
      title: "database outage",
      reporterId: "U1",
      defaultCommanderId: "U_cmd",
      correlationId: "declare-unlink-repair",
    });
    await coord.linkExternalIdentity(
      { teamId: "T1", actor: "U_cmd", correlationId: "link-before-unlink" },
      incident.id,
      "pagerduty",
      "account-1",
      "PD-UNLINK-REPAIR",
    );
    idempotency.keys.add("T1:unlink_external_identity:stale-unlink-key");

    const unlinked = await coord.unlinkExternalIdentity(
      {
        teamId: "T1",
        actor: "U_cmd",
        correlationId: "repair-unlink",
        idempotencyKey: "stale-unlink-key" as never,
      },
      incident.id,
      "pagerduty",
      "account-1",
      "PD-UNLINK-REPAIR",
    );

    expect(unlinked.hasExternalIdentity("pagerduty", "account-1", "PD-UNLINK-REPAIR")).toBe(false);
    expect(repo.externalIdentities.has("T1:pagerduty:account-1:PD-UNLINK-REPAIR")).toBe(false);
  });

  it("does not write or inspect external identity mappings before authorization", async () => {
    const { coord, repo } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });
    const ctx = { teamId: "T1", actor: "U1", correlationId: "c" };

    await expect(coord.linkExternalIdentity(ctx, inc.id, "pagerduty", "account-1", "PD-1"))
      .rejects.toThrow(/may not perform/);
    await expect(coord.unlinkExternalIdentity(ctx, inc.id, "pagerduty", "account-1", "PD-1"))
      .rejects.toThrow(/may not perform/);

    expect(repo.externalLinkCalls).toBe(0);
    expect(repo.externalLookupCalls).toBe(0);
    expect(repo.externalUnlinkCalls).toBe(0);
  });

  it("isolates workspaces", async () => {
    const { coord } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });
    await expect(coord.get(inc.id, "T2")).rejects.toThrow(/different workspace/);
  });

  it("publishes events and defaults severity", async () => {
    const { coord, published } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });
    expect(inc.severity).toBe(IncidentSeverity.Minor);
    expect(published).toContain("incident.created");
  });

  it("links channels with authorization and same-channel idempotency", async () => {
    const { coord, published } = setup();
    const inc = await coord.declare({ teamId: "T1", title: "x", reporterId: "U1", correlationId: "c" });
    await expect(
      coord.linkChannel({ teamId: "T1", actor: "U1", correlationId: "c" }, inc.id, "C2", "incident-two"),
    ).rejects.toThrow(/may not perform/);
    const linked = await coord.linkChannel(
      { teamId: "T1", actor: "U_cmd", correlationId: "c" },
      inc.id,
      "C2",
      "incident-two",
    );
    expect(linked.channelId).toBe("C2");
    expect(published).toContain("incident.channel_linked");
    const timelineBefore = linked.timeline.length;
    const same = await coord.linkChannel(
      { teamId: "T1", actor: "U_cmd", correlationId: "c" },
      inc.id,
      "C2",
      "incident-two",
    );
    expect(same.timeline).toHaveLength(timelineBefore);
  });
});
