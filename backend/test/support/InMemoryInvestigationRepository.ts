import { vi } from "vitest";

import { Investigation } from "../../domains/investigation/Investigation.js";
import { InvestigationStatus } from "../../domains/investigation/InvestigationStatus.js";
import type {
  IInvestigationRepository,
  PendingInvestigationParams,
} from "../../domains/investigation/InvestigationRepository.js";
import type { InvestigationId } from "../../domains/investigation/types.js";
import { PendingEventTracker } from "./PendingEventTracker.js";

const NON_REUSABLE_STATUSES: ReadonlySet<InvestigationStatus> = new Set([
  InvestigationStatus.Resolved,
  InvestigationStatus.Completed,
  InvestigationStatus.Archived,
]);

/**
 * Complete in-memory IInvestigationRepository for unit tests.
 *
 * It implements EVERY interface method (not just the ones a given suite
 * happens to hit) so missing-method runtime failures cannot hide inside a
 * passing test. Methods are vi.fn wrappers so suites can still assert calls or
 * stub results with mockResolvedValue.
 *
 * Pending events are tracked exactly like the durable outbox: recorded on
 * create/update, removed only by removePendingEvents.
 */
export class InMemoryInvestigationRepository implements IInvestigationRepository {
  readonly items = new Map<string, Investigation>();
  readonly pending = new PendingEventTracker();

  private readonly _versions = new Map<string, number>();
  private readonly _conversations = new Map<string, string>();
  private readonly _incidents = new Map<string, string>();
  private readonly _idempotency = new Map<string, string>();

  private all(): Investigation[] {
    return [...this.items.values()];
  }

  private reusable(): Investigation[] {
    return this.all().filter((investigation) => !NON_REUSABLE_STATUSES.has(investigation.status));
  }

  create = vi.fn(async (investigation: Investigation): Promise<Investigation> => {
    this.items.set(investigation.id, investigation);
    this._versions.set(investigation.id, investigation.version);
    this.pending.record(investigation);
    return investigation;
  });

  createOrFindByConversation = vi.fn(
    async (
      investigation: Investigation,
      identity: { conversationKey: string },
    ): Promise<{ investigation: Investigation; created: boolean }> => {
      const existingId = this._conversations.get(identity.conversationKey);
      const existing = existingId ? this.items.get(existingId) : undefined;
      if (existing) return { investigation: existing, created: false };

      await this.create(investigation);
      this._conversations.set(identity.conversationKey, investigation.id);
      return { investigation, created: true };
    },
  );

  createOrFindByIncident = vi.fn(
    async (
      investigation: Investigation,
      identity: { teamId: string; incidentId: string },
    ): Promise<{ investigation: Investigation; created: boolean }> => {
      const key = `${identity.teamId}:${identity.incidentId}`;
      const existingId = this._incidents.get(key);
      const existing = existingId ? this.items.get(existingId) : undefined;
      if (existing) return { investigation: existing, created: false };

      await this.create(investigation);
      this._incidents.set(key, investigation.id);
      return { investigation, created: true };
    },
  );

  update = vi.fn(async (investigation: Investigation): Promise<Investigation> => {
    this._versions.set(investigation.id, investigation.version);
    this.items.set(investigation.id, investigation);
    this.pending.record(investigation);
    return investigation;
  });

  findById = vi.fn(async (id: InvestigationId): Promise<Investigation | null> => {
    return this.items.get(id) ?? null;
  });

  findByStatus = vi.fn(async (status: InvestigationStatus): Promise<Investigation[]> => {
    return this.all().filter((investigation) => investigation.status === status);
  });

  findActive = vi.fn(async (): Promise<Investigation[]> => this.reusable());

  findBySlackChannel = vi.fn(async (channelId: string): Promise<Investigation[]> => {
    return this.all().filter(
      (investigation) => String(investigation.metadata.channelId ?? "") === channelId,
    );
  });

  findReusableBySlackThread = vi.fn(
    async (teamId: string, channelId: string, threadTs: string): Promise<Investigation[]> => {
      return this.reusable().filter(
        (investigation) =>
          String(investigation.metadata.teamId ?? "") === teamId &&
          String(investigation.metadata.channelId ?? "") === channelId &&
          String(investigation.metadata.threadTs ?? "") === threadTs,
      );
    },
  );

  findReusableBySlackChannel = vi.fn(
    async (teamId: string, channelId: string): Promise<Investigation[]> => {
      return this.reusable().filter(
        (investigation) =>
          String(investigation.metadata.teamId ?? "") === teamId &&
          String(investigation.metadata.channelId ?? "") === channelId,
      );
    },
  );

  findReusableByMessageTs = vi.fn(
    async (teamId: string, channelId: string, messageTs: string): Promise<Investigation[]> => {
      return this.reusable().filter(
        (investigation) =>
          String(investigation.metadata.teamId ?? "") === teamId &&
          String(investigation.metadata.channelId ?? "") === channelId &&
          String(investigation.metadata.rootMessageTs ?? "") === messageTs,
      );
    },
  );

  findByReusableSlackUser = vi.fn(
    async (params: {
      teamId: string;
      createdBy: string;
      createdAfter: Date;
    }): Promise<Investigation[]> => {
      return this.reusable().filter(
        (investigation) =>
          String(investigation.metadata.teamId ?? "") === params.teamId &&
          investigation.createdBy === params.createdBy &&
          investigation.createdAt.getTime() >= params.createdAfter.getTime(),
      );
    },
  );

  findCompleted = vi.fn(async (): Promise<Investigation[]> => {
    return this.all().filter((investigation) => investigation.status === InvestigationStatus.Completed);
  });

  findByIncidentId = vi.fn(
    async (teamId: string, incidentId: string): Promise<Investigation | null> => {
      return (
        this.all().find(
          (investigation) =>
            investigation.incidentId === incidentId &&
            String(investigation.metadata.teamId ?? "") === teamId,
        ) ?? null
      );
    },
  );

  findByIdempotencyKey = vi.fn(
    async (teamId: string, idempotencyKey: string): Promise<Investigation | null> => {
      const existingId = this._idempotency.get(`${teamId}:${idempotencyKey}`);
      return existingId ? this.items.get(existingId) ?? null : null;
    },
  );

  removePendingEvents = vi.fn(
    async (investigationId: InvestigationId, eventIds: readonly string[]): Promise<void> => {
      this.pending.remove(investigationId, eventIds);
    },
  );

  createOrFindByIdempotencyKey = vi.fn(
    async (
      teamId: string,
      idempotencyKey: string,
      _fingerprint: string,
      params: PendingInvestigationParams,
    ): Promise<{ investigation: Investigation; created: boolean }> => {
      const key = `${teamId}:${idempotencyKey}`;
      const existingId = this._idempotency.get(key);
      const existing = existingId ? this.items.get(existingId) : undefined;
      if (existing) return { investigation: existing, created: false };

      const investigation = Investigation.create({
        ...params,
        idempotencyKey,
        metadata: { ...(params.metadata ?? {}), teamId },
      });
      await this.create(investigation);
      this._idempotency.set(key, investigation.id);
      return { investigation, created: true };
    },
  );

  delete = vi.fn(async (id: InvestigationId): Promise<void> => {
    this.items.delete(id);
    this._versions.delete(id);
    this.pending.forget(id);
  });
}
