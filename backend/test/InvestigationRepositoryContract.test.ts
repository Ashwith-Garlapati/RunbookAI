/**
 * Investigation repository contract tests.
 *
 * Regression guard for the December 14 failure where in-memory repositories
 * used by SlackGateway / InvestigationFoundation / IncidentCoordinator /
 * SlackHandlers did not implement `removePendingEvents`. The service then threw
 * `TypeError: this._repository.removePendingEvents is not a function` inside its
 * fast-path catch, so the failure was swallowed and the outbox silently grew.
 *
 * Every in-memory implementation must satisfy the same contract as
 * MongoInvestigationRepository:
 *   - expose EVERY IInvestigationRepository method,
 *   - record emitted events as pending on create/update,
 *   - remove only the ids that were successfully delivered, and
 *   - keep failed/undelivered ids pending for the relay.
 */

import { describe, it, expect } from "vitest";

import { Investigation } from "../domains/investigation/Investigation.js";
import type { CreateInvestigationParams } from "../domains/investigation/Investigation.js";
import type { IInvestigationRepository } from "../domains/investigation/InvestigationRepository.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import { InMemoryInvestigationRepository } from "./support/InMemoryInvestigationRepository.js";

const REQUIRED_METHODS: ReadonlyArray<keyof IInvestigationRepository> = [
  "create",
  "createOrFindByConversation",
  "createOrFindByIncident",
  "update",
  "findById",
  "findByStatus",
  "findActive",
  "findBySlackChannel",
  "findReusableBySlackThread",
  "findReusableBySlackChannel",
  "findReusableByMessageTs",
  "findByReusableSlackUser",
  "findCompleted",
  "findByIncidentId",
  "findByIdempotencyKey",
  "removePendingEvents",
  "createOrFindByIdempotencyKey",
  "delete",
];

function params(overrides: Partial<CreateInvestigationParams> = {}): CreateInvestigationParams {
  return {
    title: "Contract investigation",
    description: "Repository contract",
    severity: "high",
    trigger: Trigger.create({
      source: TriggerSource.Slack,
      type: TriggerType.Mention,
      actor: "U12345",
      payload: { channel: "C12345" },
    }),
    createdBy: "U12345",
    ...overrides,
  };
}

describe("IInvestigationRepository contract (in-memory)", () => {
  it("implements every method declared by the interface", () => {
    const repository: IInvestigationRepository = new InMemoryInvestigationRepository();

    for (const method of REQUIRED_METHODS) {
      expect(typeof repository[method], `missing method: ${method}`).toBe("function");
    }
  });

  it("records the events emitted by create as pending", async () => {
    const repository = new InMemoryInvestigationRepository();
    const investigation = Investigation.create(params());
    const emitted = investigation.peekEvents().map((event) => event.eventId);

    expect(emitted.length).toBeGreaterThan(0);

    await repository.create(investigation);

    expect(repository.pending.list(investigation.id).sort()).toEqual([...emitted].sort());
  });

  it("removes only delivered ids and preserves ids whose delivery failed", async () => {
    const repository = new InMemoryInvestigationRepository();
    const investigation = Investigation.create(params());
    investigation.start();
    await repository.create(investigation);

    const [delivered, failed] = investigation.peekEvents().map((event) => event.eventId);
    expect(delivered).toBeDefined();
    expect(failed).toBeDefined();

    await repository.removePendingEvents(investigation.id, [delivered!]);

    const pending = repository.pending.list(investigation.id);
    expect(pending).not.toContain(delivered);
    expect(pending).toContain(failed);
  });

  it("ignores empty and unknown id batches without touching real pending ids", async () => {
    const repository = new InMemoryInvestigationRepository();
    const investigation = Investigation.create(params());
    await repository.create(investigation);
    const before = repository.pending.list(investigation.id);

    await repository.removePendingEvents(investigation.id, []);
    await repository.removePendingEvents(investigation.id, ["event-that-was-never-pending"]);

    expect(repository.pending.list(investigation.id).sort()).toEqual([...before].sort());
  });

  it("records newly emitted events on update without dropping older pending ids", async () => {
    const repository = new InMemoryInvestigationRepository();
    const investigation = Investigation.create(params());
    await repository.create(investigation);
    const createdIds = repository.pending.list(investigation.id);

    investigation.start();
    const updated = await repository.update(investigation);
    const pending = repository.pending.list(updated.id);

    for (const id of createdIds) expect(pending).toContain(id);
    expect(pending.length).toBeGreaterThan(createdIds.length);
  });

  it("forgets pending events when the investigation is deleted", async () => {
    const repository = new InMemoryInvestigationRepository();
    const investigation = Investigation.create(params());
    await repository.create(investigation);

    await repository.delete(investigation.id);

    expect(repository.pending.list(investigation.id)).toEqual([]);
  });
});
