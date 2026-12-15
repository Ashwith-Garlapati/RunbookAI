import { describe, it, expect } from "vitest";

import { Incident } from "../domains/incident/Incident.js";
import { EvidenceItem } from "../domains/investigation/EvidenceItem.js";
import { EvidenceSource } from "../domains/investigation/EvidenceSource.js";
import type { IEvidenceRepository } from "../domains/investigation/RepositoryInterfaces.js";
import { InvestigationContextBuilder, orderEvidence } from "../services/investigationContext.js";
import { normalizeSlackMessage } from "../services/slackEvidence.js";

function buildIncident() {
  const incident = Incident.declare({
    teamId: "T1",
    title: "Checkout API returning 500s on /checkout",
    description: "payments-service timeout errors",
    affectedService: "payments-service",
    reporterId: "U-reporter",
  });
  incident.attachChannel("U-reporter", "C-inc-142", "inc-checkout-142", null);
  incident.postUpdate("U-responder", { text: "Seeing 500s from authorization service" });
  return incident;
}

function slackItem(ts: string, text: string, threadTs?: string): EvidenceItem {
  const normalized = normalizeSlackMessage({
    teamId: "T1",
    channelId: "C-inc-142",
    message: { ts, user: "U1", text, ...(threadTs ? { thread_ts: threadTs } : {}) },
  });
  return EvidenceItem.createCanonical({
    investigationId: "inv-142",
    source: EvidenceSource.Slack,
    type: normalized.type,
    sourceId: normalized.sourceId,
    teamId: "T1",
    incidentId: "inc-142",
    content: normalized.content,
    searchableText: normalized.content,
    ...(normalized.occurredAt ? { occurredAt: normalized.occurredAt } : {}),
    provenance: { ...normalized.provenance },
  });
}

function githubItem(sourceId: string, content: string): EvidenceItem {
  return EvidenceItem.createCanonical({
    investigationId: "inv-142",
    source: EvidenceSource.GitHub,
    type: "github.commit",
    sourceId,
    content,
    provenance: { owner: "company", repository: "company/payments-service", commitSha: "abc123" },
  });
}

function repoWith(items: EvidenceItem[]): IEvidenceRepository {
  return {
    create: async () => {},
    update: async () => true,
    findById: async () => null,
    findByInvestigationId: async () => items,
  };
}

function fakeCoordinator(incident: Incident) {
  return { get: async () => incident, findByChannel: async () => incident } as never;
}

describe("InvestigationContext", () => {
  it("builds incident + complete Slack evidence (acceptance shape)", () => {
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const items = [
      slackItem("7.000100", "Rollback completed."),
      slackItem("1.000100", "Checkout API latency is increasing."),
      slackItem("4.000100", "Rolling back deployment 841."),
      slackItem("5.000100", "Rollback is running.", "4.000100"),
      slackItem("6.000100", "Errors are dropping.", "4.000100"),
      slackItem("2.000100", "We are seeing 500s."),
      slackItem("3.000100", "Looks like authorization.", "2.000100"),
    ];
    const ctx = builder.build({ teamId: "T1", incidentId: incident.id, investigationId: "inv-142", incident, items });
    expect(ctx.slackEvidence).toHaveLength(7);
    expect(ctx.evidenceSummary).toMatchObject({ slackCount: 7, githubCount: 0, totalCount: 7 });
    expect(ctx.availableSources).toEqual(["slack"]);
    expect(ctx.incident.title).toContain("Checkout");
    expect(ctx.timeline.length).toBeGreaterThan(0);
    // Parent precedes its replies.
    const order = ctx.slackEvidence.map((e) => e.sourceId);
    expect(order.indexOf("slack:T1:C-inc-142:4.000100")).toBeLessThan(order.indexOf("slack:T1:C-inc-142:4.000100:5.000100"));
    expect(ctx.investigationWindow.start).toBe(incident.createdAt.toISOString());
  });

  it("combines Slack + GitHub evidence with repositories and participants", () => {
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const ctx = builder.build({
      teamId: "T1",
      incidentId: incident.id,
      investigationId: "inv-142",
      incident,
      items: [slackItem("1.000100", "500s on /checkout"), githubItem("company/payments-service@abc123", "fix auth")],
    });
    expect(ctx.availableSources).toEqual(["github", "slack"]);
    expect(ctx.evidenceSummary).toMatchObject({ slackCount: 1, githubCount: 1, totalCount: 2 });
    expect(ctx.repositories).toEqual(["company/payments-service"]);
    expect(ctx.participants).toContain("U-reporter");
    expect(ctx.participants).toContain("U1");
    expect(ctx.affectedServices).toEqual(["payments-service"]);
    expect(ctx.endpoints).toContain("/checkout");
    expect(ctx.errors).toContain("500");
  });

  it("handles GitHub-only, Slack-only, and empty evidence without fabrication", () => {
    const incident = Incident.declare({ teamId: "T1", title: "Blip", reporterId: "U1" });
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const gh = builder.build({
      teamId: "T1",
      incidentId: incident.id,
      investigationId: "inv-1",
      incident,
      items: [githubItem("r@sha", "x")],
    });
    expect(gh.availableSources).toEqual(["github"]);
    expect(gh.slackEvidence).toHaveLength(0);
    const empty = builder.build({ teamId: "T1", incidentId: incident.id, investigationId: "inv-1", incident, items: [] });
    expect(empty.evidenceSummary.totalCount).toBe(0);
    expect(empty.availableSources).toEqual([]);
    expect(empty.endpoints).toEqual([]);
    expect(empty.errors).toEqual([]);
    expect(empty.repositories).toEqual([]);
    expect(empty.symptoms).toEqual(["Blip"]);
  });

  it("orders deterministically regardless of input order", () => {
    const a = slackItem("2.000100", "b");
    const b = slackItem("1.000100", "a");
    const c = githubItem("r@sha", "x");
    expect(orderEvidence([c, a, b]).map((i) => i.sourceId)).toEqual(orderEvidence([a, b, c]).map((i) => i.sourceId));
    // Same-second tie broken deterministically (parent before reply).
    const parent = slackItem("5.000100", "p");
    const reply = slackItem("5.000100", "r", "5.000100");
    void reply;
    const tied = orderEvidence([slackItem("5.000100", "r2", "5.000100"), parent]);
    expect(tied[0]?.type).toBe("MESSAGE");
  });

  it("buildForIncident loads incident + stored evidence", async () => {
    const incident = buildIncident();
    const stored = [slackItem("1.000100", "We are seeing 500s.")];
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith(stored));
    const ctx = await builder.buildForIncident({ teamId: "T1", incidentId: incident.id, investigationId: "inv-142" });
    expect(ctx.incidentId).toBe(incident.id);
    expect(ctx.teamId).toBe("T1");
    expect(ctx.slackEvidence).toHaveLength(1);
    expect(ctx.version).toBe("1");
  });

  it("preserves evidence IDs and source provenance", () => {
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const items = [slackItem("1.000100", "We are seeing 500s."), githubItem("company/payments-service@abc123", "fix auth")];
    const ctx = builder.build({ teamId: "T1", incidentId: incident.id, investigationId: "inv-142", incident, items });
    expect(ctx.slackEvidence[0]?.id).toBe(items[0]?.id);
    expect(ctx.githubEvidence[0]?.id).toBe(items[1]?.id);
    expect(ctx.slackEvidence[0]?.sourceId).toBe(items[0]?.sourceId);
    expect(ctx.slackEvidence[0]?.provenance["channelId"]).toBe("C-inc-142");
    expect(ctx.githubEvidence[0]?.provenance["repository"]).toBe("company/payments-service");
    expect(ctx.slackEvidence[0]?.content).toBe(items[0]?.content);
  });

  it("includes NLP enrichment where available and omits it otherwise", async () => {
    const { EvidenceEnrichmentService } = await import("../services/evidenceEnrichment.js");
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const enricher = new EvidenceEnrichmentService();
    const enriched = enricher.enrichOne(slackItem("1.000100", "payments-service 500 on /checkout"));
    const plain = slackItem("2.000100", "acknowledged");
    const ctx = builder.build({ teamId: "T1", incidentId: incident.id, investigationId: "inv-142", incident, items: [enriched, plain] });
    const withNlp = ctx.slackEvidence.find((e) => e.sourceId === enriched.sourceId);
    expect(withNlp?.enrichment?.version).toBe("1");
    expect(withNlp?.enrichment?.services).toContain("payments-service");
    // Raw content is preserved alongside enrichment.
    expect(withNlp?.content).toBe("payments-service 500 on /checkout");
    const withoutNlp = ctx.slackEvidence.find((e) => e.sourceId === plain.sourceId);
    expect(withoutNlp?.enrichment).toBeUndefined();
  });

  it("builds from partial evidence without fabrication", () => {
    const incident = Incident.declare({ teamId: "T1", title: "Blip", reporterId: "U1" });
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    // Only one thread survived a partial collection; the rest never stored.
    const ctx = builder.build({
      teamId: "T1",
      incidentId: incident.id,
      investigationId: "inv-1",
      incident,
      items: [slackItem("2.000100", "We are seeing 500s.", "2.000100")],
    });
    expect(ctx.evidenceSummary).toMatchObject({ slackCount: 1, githubCount: 0, totalCount: 1 });
    expect(ctx.slackEvidence).toHaveLength(1);
    expect(ctx.symptoms).toEqual(["Blip"]);
    expect(ctx.affectedServices).toEqual([]);
  });

  it("uses actual incident identifiers and never invents symptoms", () => {
    const incident = buildIncident();
    let seenIncidentId = "";
    let seenTeam = "";
    const coordinator = {
      get: async (incidentId: string, teamId: string) => {
        seenIncidentId = incidentId;
        seenTeam = teamId;
        return incident;
      },
    } as never;
    const builder = new InvestigationContextBuilder(coordinator, repoWith([slackItem("1.000100", "x")]));
    return builder.buildForIncident({ teamId: "T-ACTUAL", incidentId: incident.id }).then((ctx) => {
      expect(seenIncidentId).toBe(incident.id);
      expect(seenTeam).toBe("T-ACTUAL");
      expect(ctx.incidentId).toBe(incident.id);
      expect(ctx.teamId).toBe("T-ACTUAL");
      // Symptoms mirror incident title/description exactly — nothing inferred.
      expect(ctx.symptoms).toEqual(["Checkout API returning 500s on /checkout", "payments-service timeout errors"]);
      expect(ctx.affectedServices).toEqual(["payments-service"]);
    });
  });

  it("rebuilds from authoritative records instead of a stale snapshot", () => {
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const params = { teamId: "T1", incidentId: incident.id, investigationId: "inv-142", incident, items: [] as ReturnType<typeof slackItem>[] };
    const first = builder.build(params);
    expect(first.incident.title).toContain("Checkout");
    incident.postUpdate("U-responder", { text: "Rollback completed, errors dropping" });
    const second = builder.build({ ...params, items: [slackItem("7.000100", "Rollback completed.")] });
    expect(second.timeline.length).toBeGreaterThan(first.timeline.length);
    expect(second.slackEvidence).toHaveLength(1);
    expect(second.evidenceSummary.totalCount).toBe(1);
  });

  it("resolves the investigation from the linked incident record when omitted", async () => {
    const incident = buildIncident();
    const linked = Incident.reconstitute({ ...incident.toProps(), investigationId: "inv-linked" });
    const seen: string[] = [];
    const repo: IEvidenceRepository = {
      create: async () => {},
      update: async () => true,
      findById: async () => null,
      findByInvestigationId: async (id) => {
        seen.push(id);
        return [];
      },
    };
    const coordinator = { get: async () => linked } as never;
    const builder = new InvestigationContextBuilder(coordinator, repo);
    const ctx = await builder.buildForIncident({ teamId: "T1", incidentId: linked.id });
    // Authoritative incident record wins: evidence is read for inv-linked,
    // never for the incident id, and the context carries the linked id.
    expect(seen).toEqual(["inv-linked"]);
    expect(ctx.investigationId).toBe("inv-linked");
    expect(ctx.incidentId).toBe(linked.id);
  });

  it("handles repeated context construction deterministically", () => {
    const incident = buildIncident();
    const builder = new InvestigationContextBuilder(fakeCoordinator(incident), repoWith([]));
    const items = [slackItem("2.000100", "b"), slackItem("1.000100", "a"), githubItem("r@sha", "x")];
    const params = { teamId: "T1", incidentId: incident.id, investigationId: "inv-142", incident, items };
    const first = builder.build(params);
    const second = builder.build(params);
    const { generatedAt: _g1, ...rest1 } = first;
    const { generatedAt: _g2, ...rest2 } = second;
    void _g1;
    void _g2;
    expect(rest2).toEqual(rest1);
  });
});
