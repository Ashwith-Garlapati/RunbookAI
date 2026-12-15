/**
 * Item 3 (E): EXPLAIN proof that the relay claim query uses
 * idx_investigation_pending_relay_v1 and examines close to nReturned.
 *
 * Inserts 5,000 investigations (about 20 with pendingEvents) and runs the exact
 * production claim filter exported by MongoInvestigationRepository.
 */
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildPendingRelayClaimFilter } from "../infrastructure/MongoInvestigationRepository.js";
import { InvestigationModel, type IInvestigationDoc } from "../models/Investigation.model.js";

const uri = process.env.MONGODB_TEST_URI;

interface PlanNode {
  stage?: string;
  indexName?: string;
  inputStage?: PlanNode;
  inputStages?: PlanNode[];
}

interface ExplainResult {
  queryPlanner?: { winningPlan?: PlanNode };
  executionStats?: {
    nReturned?: number;
    totalKeysExamined?: number;
    totalDocsExamined?: number;
  };
}

function collectStages(node: PlanNode | undefined, out: PlanNode[] = []): PlanNode[] {
  if (!node) return out;
  out.push(node);
  if (node.inputStage) collectStages(node.inputStage, out);
  for (const child of node.inputStages ?? []) collectStages(child, out);
  return out;
}

describe.skipIf(!uri)("Relay claim query plan (EXPLAIN)", () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `item3_explain_${Date.now().toString().slice(-6)}` });
    await InvestigationModel.ensureIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
  });

  it("uses idx_investigation_pending_relay_v1 with docs examined close to nReturned", async () => {
    const now = new Date();
    const docs: IInvestigationDoc[] = [];

    for (let i = 0; i < 5000; i++) {
      const id = randomUUID();
      const doc: IInvestigationDoc = {
        _id: id,
        title: `explain-${i}`,
        description: "relay claim explain",
        severity: "high",
        status: "draft",
        trigger: {
          id: randomUUID(),
          source: "slack",
          type: "mention",
          actor: "U-explain",
          payload: {},
          timestamp: now,
          metadata: {},
        },
        createdBy: "U-explain",
        createdAt: now,
        updatedAt: now,
        affectedServices: [],
        tags: [],
        evidenceIds: [],
        findingIds: [],
        timelineEventIds: [],
        metadata: {},
        version: 1,
      };

      if (i < 20) {
        doc.pendingEvents = [
          {
            eventId: `${id}:2:0`,
            eventType: "StatusChanged",
            investigationId: id,
            version: 2,
            index: 0,
            payload: { from: "draft", to: "collecting_evidence" },
            occurredAt: new Date(now.getTime() - 1000),
            enqueuedAt: new Date(now.getTime() - 1000),
            attempts: 0,
          },
        ];
      }
      docs.push(doc);
    }

    await InvestigationModel.insertMany(docs);

    const filter = buildPendingRelayClaimFilter(new Date(), 0);
    const result = (await InvestigationModel.find(filter)
      .sort({ relayLockedUntil: 1, updatedAt: 1 })
      .limit(25)
      .explain("executionStats")) as unknown as ExplainResult;

    const winningPlan = result.queryPlanner?.winningPlan;
    const stages = collectStages(winningPlan);
    const indexScan = stages.find((stage) => stage.stage === "IXSCAN") ?? null;
    const stats = result.executionStats ?? {};
    const nReturned = stats.nReturned ?? 0;
    const totalKeysExamined = stats.totalKeysExamined ?? 0;
    const totalDocsExamined = stats.totalDocsExamined ?? 0;

    console.log("EXPLAIN_WINNING_PLAN=" + JSON.stringify(winningPlan));
    console.log(
      "EXPLAIN_STATS=" +
        JSON.stringify({
          stages: stages.map((stage) => stage.stage),
          indexName: indexScan?.indexName ?? null,
          nReturned,
          totalKeysExamined,
          totalDocsExamined,
        }),
    );

    expect(stages.map((stage) => stage.stage)).not.toContain("COLLSCAN");
    expect(indexScan).not.toBeNull();
    expect(indexScan?.indexName).toBe("idx_investigation_pending_relay_v1");
    expect(nReturned).toBe(20);
    expect(totalKeysExamined).toBeLessThanOrEqual(nReturned * 3 + 5);
    expect(totalDocsExamined).toBeLessThanOrEqual(nReturned * 3 + 5);
    // 5,000-document seed + EXPLAIN is legitimately slow when the whole suite
    // runs in parallel; the assertions above are unchanged.
  }, 60_000);
});
