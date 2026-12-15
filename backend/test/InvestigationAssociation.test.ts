import { describe, it, expect, beforeEach } from "vitest";
import { InvestigationService } from "../domains/investigation/InvestigationService.js";
import type { ConversationContext } from "../domains/investigation/InvestigationService.js";
import { InvestigationStatus, InvestigationConcurrencyError, IdempotencyConflictError } from "../domains/investigation/InvestigationStatus.js";
import { Trigger } from "../domains/investigation/Trigger.js";
import { TriggerSource } from "../domains/investigation/TriggerSource.js";
import { TriggerType } from "../domains/investigation/TriggerType.js";
import { TimelineService } from "../domains/investigation/TimelineService.js";
import { TimelineEventType } from "../domains/investigation/TimelineEventType.js";
import { InProcessEventBus } from "../infrastructure/InProcessEventBus.js";
import { TriggerRegistry } from "../domains/trigger/TriggerRegistry.js";
import { TriggerFactory } from "../domains/trigger/TriggerFactory.js";
import { TriggerDispatcher } from "../domains/trigger/TriggerDispatcher.js";
import { SlackSlashCommandAdapter } from "../domains/trigger/adapters/SlackSlashCommandAdapter.js";
import { SlackMentionAdapter } from "../domains/trigger/adapters/SlackMentionAdapter.js";
import { Investigation } from "../domains/investigation/Investigation.js";
import type { IInvestigationRepository, PendingInvestigationParams } from "../domains/investigation/InvestigationRepository.js";
import type { InvestigationId } from "../domains/investigation/types.js";
import type { IDomainEvent, IEventHandler } from "../domains/investigation/interfaces.js";
import type { IIdempotencyStore } from "../domains/incident/IncidentRepository.js";
import type {
  TriggerDispatchCreated,
  TriggerDispatchExistingIdempotent,
  TriggerDispatchRejected,
} from "../domains/trigger/interfaces.js";
import { PendingEventTracker } from "./support/PendingEventTracker.js";

class MemoryIdempotencyStore implements IIdempotencyStore {
  private readonly claimed = new Map<string, string>(); // key -> investigationId
  async claim(teamId: string, key: string, _ttlSeconds?: number): Promise<boolean> {
    const k = `${teamId}:${key}`;
    if (this.claimed.has(k)) return false;
    this.claimed.set(k, ""); // Will be updated with investigationId after creation
    return true;
  }
  async release(teamId: string, key: string): Promise<void> {
    this.claimed.delete(`${teamId}:${key}`);
  }
  // Test helper to store investigationId after creation
  setInvestigationId(teamId: string, key: string, investigationId: string): void {
    this.claimed.set(`${teamId}:${key}`, investigationId);
  }
  // Test helper to get investigationId for duplicate detection
  getInvestigationId(teamId: string, key: string): string | undefined {
    return this.claimed.get(`${teamId}:${key}`);
  }
}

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

  private readonly sorted = (items: Investigation[]): Investigation[] =>
    [...items].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  async create(investigation: Investigation): Promise<Investigation> {
    this.items.set(investigation.id, investigation);
    this.versions.set(investigation.id, investigation.version);
    this.pending.record(investigation);
    const conversationKey = String(investigation.metadata.conversationKey ?? "");
    if (conversationKey) this.conversationIndex.set(conversationKey, investigation.id);
    return investigation;
  }

  async createOrFindByConversation(
    investigation: Investigation,
    identity: { conversationKey: string },
  ): Promise<{ investigation: Investigation; created: boolean }> {
    const existingId = this.conversationIndex.get(identity.conversationKey);
    if (existingId) {
      const existing = this.items.get(existingId);
      if (existing) return { investigation: existing, created: false };
    }
    this.items.set(investigation.id, investigation);
    this.versions.set(investigation.id, investigation.version);
    this.pending.record(investigation);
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
    this.items.set(investigation.id, investigation);
    this.versions.set(investigation.id, investigation.version);
    this.pending.record(investigation);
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

  // Mirrors the Mongo repository's canonical metadata field and legacy alias.
  async findBySlackChannel(channelId: string): Promise<Investigation[]> {
    return this.sorted(
      this.all().filter(
        (inv) => inv.metadata.channelId === channelId || inv.metadata.slackChannelId === channelId,
      ),
    );
  }

  async findReusableBySlackThread(
    teamId: string,
    channelId: string,
    threadTs: string,
  ): Promise<Investigation[]> {
    return this.sorted(
      this.reusable().filter(
        (inv) =>
          inv.metadata.teamId === teamId &&
          inv.metadata.channelId === channelId &&
          inv.metadata.threadTs === threadTs,
      ),
    );
  }

  // Matches MongoInvestigationRepository - queries channelId
  async findReusableBySlackChannel(teamId: string, channelId: string): Promise<Investigation[]> {
    return this.sorted(
      this.reusable().filter(
        (inv) => inv.metadata.teamId === teamId && inv.metadata.channelId === channelId,
      ),
    );
  }

  // Used for main-channel message idempotence - finds by rootMessageTs instead of threadTs
  async findReusableByMessageTs(
    teamId: string,
    channelId: string,
    messageTs: string,
  ): Promise<Investigation[]> {
    return this.sorted(
      this.reusable().filter(
        (inv) =>
          inv.metadata.teamId === teamId &&
          inv.metadata.channelId === channelId &&
          inv.metadata.rootMessageTs === messageTs,
      ),
    );
  }

  async findByReusableSlackUser(params: {
    teamId: string;
    createdBy: string;
    createdAfter: Date;
  }): Promise<Investigation[]> {
    return this.sorted(
      this.reusable().filter(
        (inv) =>
          inv.metadata.teamId === params.teamId &&
          inv.createdBy === params.createdBy &&
          inv.createdAt.getTime() >= params.createdAfter.getTime(),
      ),
    );
  }

  async findByIncidentId(teamId: string, incidentId: string): Promise<Investigation | null> {
    const all = this.all();
    for (const inv of all) {
      if (inv.incidentId === incidentId && inv.metadata.teamId === teamId) {
        return inv;
      }
    }
    return null;
  }

  async findByExternalIdentity(
    teamId: string,
    provider: string,
    externalId: string
  ): Promise<Investigation[]> {
    return this.sorted(
      this.all().filter(
        (inv) =>
          inv.metadata.teamId === teamId &&
          inv.externalIdentities &&
          inv.externalIdentities[provider] === externalId,
      ),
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
    return { investigation: await this.create(investigation), created: true };
  }

  async delete(id: string): Promise<void> {
    const investigation = this.items.get(id);
    const conversationKey = String(investigation?.metadata.conversationKey ?? "");
    if (conversationKey) this.conversationIndex.delete(conversationKey);
    this.items.delete(id);
    this.versions.delete(id);
    this.pending.forget(id);
  }

  async removePendingEvents(investigationId: InvestigationId, eventIds: readonly string[]): Promise<void> {
    this.pending.remove(investigationId, eventIds);
  }

  allForTest(): Investigation[] {
    return this.all();
  }
}

interface ConversationSeed {
  readonly teamId: string;
  readonly channelId: string;
  readonly threadTs?: string;
  readonly rootMessageTs?: string;
}

function createTrigger(actor: string, conversation: ConversationSeed): Trigger {
  const threadTs = conversation.threadTs ?? "";
  return Trigger.create({
    source: TriggerSource.Slack,
    type: TriggerType.Mention,
    actor,
    payload: { channel: conversation.channelId, teamId: conversation.teamId, threadTs },
    metadata: {
      slackUserId: actor,
      slackChannelId: conversation.channelId,
      slackTeamId: conversation.teamId,
      threadTs,
      messageTs: conversation.rootMessageTs ?? "1000000000.000000",
    },
  });
}

function contextMetadata(conversation: ConversationSeed): Record<string, unknown> {
  return {
    teamId: conversation.teamId,
    channelId: conversation.channelId,
    threadTs: conversation.threadTs ?? "",
    rootMessageTs: conversation.rootMessageTs ?? "",
  };
}

describe("Investigation Association", () => {
  let service: InvestigationService;
  let repository: IInvestigationRepository;
  let eventBus: InProcessEventBus;
  let timelineService: TimelineService;
  let publishedEvents: IDomainEvent[];

  beforeEach(() => {
    repository = new MemoryRepository();
    eventBus = new InProcessEventBus();
    timelineService = new TimelineService();
    publishedEvents = [];
    const collector: IEventHandler = {
      handle: async (event) => {
        publishedEvents.push(event);
      },
    };
    eventBus.subscribe("*", collector);
    service = new InvestigationService(repository, eventBus, timelineService);
  });

  async function seed(conversation: ConversationSeed, actor = "U12345"): Promise<Investigation> {
    return service.createInvestigation({
      title: "Seeded investigation",
      description: "seed",
      severity: "medium",
      trigger: createTrigger(actor, conversation),
      createdBy: actor,
      metadata: contextMetadata(conversation),
    });
  }

  async function acquire(conversation: ConversationContext, actor = "U12345") {
    const seedConv: ConversationSeed = {
      teamId: conversation.teamId ?? "",
      channelId: conversation.channelId ?? "",
      threadTs: conversation.threadTs ?? "",
      rootMessageTs: conversation.rootMessageTs ?? "",
    };
    return service.createOrAssociateInvestigation({
      title: "Investigate this incident",
      description: "Investigate this incident",
      severity: "medium",
      trigger: createTrigger(actor, seedConv),
      createdBy: actor,
      metadata: contextMetadata(seedConv),
      conversation,
    });
  }

  const C1: ConversationSeed = {
    teamId: "T1",
    channelId: "C1",
    rootMessageTs: "1111111111.111111",
  };
  const C2: ConversationSeed = {
    teamId: "T1",
    channelId: "C2",
    rootMessageTs: "2222222222.222222",
  };

  it("creates a new investigation when nothing matches", async () => {
    const result = await acquire(C1);

    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    const inv = result.investigation;
    expect(inv.metadata.channelId).toBe("C1");
    expect(inv.metadata.teamId).toBe("T1");
    expect(inv.metadata.threadTs).toBe("");
    expect(inv.metadata.rootMessageTs).toBe("1111111111.111111");
    expect(inv.createdBy).toBe("U12345");
  });

  it("creates new investigation when thread differs from /investigate-created one (no channel fallback)", async () => {
    // /investigate creates investigation with threadTs = "" (no thread context)
    await seed(C1);

    // Mention in a thread (different threadTs) should NOT match via channel fallback
    // It should create a new investigation
    const result = await acquire({ teamId: "T1", channelId: "C1", threadTs: "300.300" });

    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    const timeline = await service.getTimeline(result.investigation.id);
    expect(timeline.filter((entry) => entry.type === TimelineEventType.Associated)).toHaveLength(0);
  });

  it("reuses an investigation via exact thread match without any new events", async () => {
    const seededInv = await seed({ ...C1, threadTs: "100.100" });

    const result = await acquire({ ...C1, threadTs: "100.100" });

    expect(result.kind).toBe("reused");
    if (result.kind !== "reused") return;
    expect(result.association).toBe("thread");
    expect(result.investigation.id).toBe(seededInv.id);

    const associatedEvents = publishedEvents.filter((e) => e.eventType === "ConversationAssociated");
    expect(associatedEvents).toHaveLength(0);

    const timeline = await service.getTimeline(seededInv.id);
    expect(timeline.filter((entry) => entry.type === TimelineEventType.Associated)).toHaveLength(0);
  });

  it("returns the same investigation on repeated mentions (idempotent via conversation match)", async () => {
    await seed(C1);

    const first = await acquire(C1);
    const baselineEvents = publishedEvents.length;
    const second = await acquire(C1);

    expect(first.kind).toBe("reused");
    expect(second.kind).toBe("reused");
    if (first.kind !== "reused" || second.kind !== "reused") return;
    expect(first.investigation.id).toBe(second.investigation.id);

    expect(publishedEvents.length).toBe(baselineEvents);
    const timeline = await service.getTimeline(first.investigation.id);
    expect(timeline.filter((entry) => entry.type === TimelineEventType.Associated)).toHaveLength(0);
  });

  // UPDATED: The product requirement is that unrelated conversations must NOT
  // silently share an investigation merely because the same user triggered them
  // within 30 minutes. This test now verifies that different channels = separate investigations.
  it("does NOT auto-associate across channels just because same user within 30 minutes", async () => {
    await seed(C2);

    const result = await acquire(C1);

    // Should NOT reuse via recent_user fallback - different channel means different conversation
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    const timeline = await service.getTimeline(result.investigation.id);
    expect(timeline.filter((entry) => entry.type === TimelineEventType.Associated)).toHaveLength(0);
  });

  it("asks the user to choose when the SAME THREAD matches multiple investigations", async () => {
    // Two investigations created in the SAME thread (should be rare but possible via race)
    await seed({ ...C1, threadTs: "100.100" });
    await seed({ ...C1, threadTs: "100.100" });

    const result = await acquire({ ...C1, threadTs: "100.100" });

    expect(result.kind).toBe("needs_choice");
    if (result.kind !== "needs_choice") return;
    expect(result.candidates).toHaveLength(2);
  });

  it("asks the user to choose when multiple root investigations exist in the channel", async () => {
    await seed(C1);
    await seed(C1);

    const result = await acquire(C1);

    expect(result.kind).toBe("needs_choice");
    if (result.kind !== "needs_choice") return;
    expect(result.candidates).toHaveLength(2);
  });

  it("never reuses a resolved investigation", async () => {
    const resolved = await seed(C1);
    await service.resolveInvestigation(resolved.id, "U99999");

    const result = await acquire(C1);

    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.investigation.id).not.toBe(resolved.id);
  });

  it("never reuses an archived investigation", async () => {
    const archived = await seed(C1);
    await service.startInvestigation(archived.id);
    await service.changeStatus(archived.id, InvestigationStatus.Analyzing);
    await service.changeStatus(archived.id, InvestigationStatus.GeneratingFindings);
    await service.resolveInvestigation(archived.id, "U99999");
    await service.changeStatus(archived.id, InvestigationStatus.GeneratingRunbook);
    await service.changeStatus(archived.id, InvestigationStatus.WaitingApproval);
    await service.complete(archived.id);
    await service.archive(archived.id);
    expect(archived.status).toBe(InvestigationStatus.Archived);

    const result = await acquire(C1);

    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.investigation.id).not.toBe(archived.id);
  });

  it("creates a clean investigation when no conversation context is present", async () => {
    const result = await service.createOrAssociateInvestigation({
      title: "No conversation",
      description: "No conversation",
      severity: "medium",
      trigger: createTrigger("U123", { teamId: "", channelId: "", threadTs: "" }),
      createdBy: "U123",
    });

    expect(result.kind).toBe("created");
  });
});

// ============================================================================
// REGRESSION TESTS: Bug Exposures for Conversation-to-Investigation Association
// ============================================================================
//
// Slack message structure:
// - Root message (standalone or thread parent): has ts, NO thread_ts field
//   The root's ts IS the thread identifier for the conversation
// - Reply in thread: has ts (reply's own timestamp), thread_ts = root's ts
//
// Association logic should use:
// - For root: threadTs = "" (no thread) OR threadTs = root's ts (it IS the thread)
// - For reply: threadTs = thread_ts (root's ts)
//
// Regression coverage for previously reported defects. These tests now
// assert the corrected behavior: root/reply normalization, canonical channel
// metadata, conversation-specific identity, cross-channel isolation, delivery
// deduplication, and atomic concurrent creation.

describe("Regression Tests: Thread Matching Bug (root vs reply)", () => {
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

  /**
   * REGRESSION TEST #1 (FIXED): Thread Matching Root vs Reply
   *
   * Slack convention:
   * - Root message: has ts = "1111111111.111111", NO thread_ts field
   * - Reply: has ts = "2222222222.222222", thread_ts = "1111111111.111111" (root's ts)
   *
   * The thread identifier is the root message's ts. All messages in the thread
   * (including the root) share this same thread_ts value.
   *
   * FIX: SlackMentionAdapter now stores the thread identifier (root ts) in threadTs
   * for BOTH root and reply. Root message (no thread_ts) uses its own ts as thread identifier.
   * Reply uses thread_ts from event. Both will have threadTs = "100.100".
   *
   * Expected: Reply should match root's investigation via THREAD association
   */
  it("FIXED #1: Reply in thread matches investigation created from root message via THREAD association", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    // STEP 1: Create root message in channel C1 (no thread_ts field in Slack event)
    // Root message ts = "100.100" - this IS the thread identifier
    const rootEvent = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate checkout API failures",
      ts: "100.100",  // This IS the thread identifier
      channel: "C1",
      team: "T1",
      api_app_id: "A12345",
      // NOTE: No thread_ts field for root messages!
    };

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;
    const rootTrigger = factory.create(mentionAdapter, rootEvent);
    const rootResult = await dispatcher.dispatch(rootTrigger, { associate: true });
    expect(rootResult.kind).toBe("CREATED");
    const rootId = (rootResult as TriggerDispatchCreated).investigationId;

    // Verify the investigation metadata - root message stores its own ts as thread identifier
    const storedInv = await service.getInvestigation(rootId);
    expect(storedInv).toBeDefined();
    // FIXED: Root message now stores threadTs = "100.100" (its own ts = thread identifier)
    expect(storedInv!.metadata.threadTs).toBe("100.100");

    // STEP 2: Reply in the same thread (thread_ts = root's timestamp)
    const replyEvent = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate checkout API failures",
      ts: "200.200",  // Reply timestamp
      channel: "C1",
      thread_ts: "100.100",  // Thread timestamp = root's timestamp
      team: "T1",
      api_app_id: "A12345",
    };

    const replyTrigger = factory.create(mentionAdapter, replyEvent);
    const replyResult = await dispatcher.dispatch(replyTrigger, { associate: true });

    // EXPECTED: Should reuse the same investigation via THREAD match
    expect(replyResult.kind).toBe("EXISTING_IDEMPOTENT_RESULT");
    const replyInvestigation = replyResult as TriggerDispatchExistingIdempotent;
    expect(replyInvestigation.investigationId).toBe(rootId);
  });
});

describe("Regression Tests: Channel Field Mismatch Bug", () => {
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

  /**
   * REGRESSION TEST #2: Channel Field Mismatch in Repository Methods
   *
   * Repository lookups must use the canonical metadata.channelId field.
   * findBySlackChannel also reads the legacy metadata.slackChannelId alias
   * so records created before the canonicalization remain discoverable.
   */
  it("FIXED #2: Channel query methods use consistent metadata fields", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    // Create investigation via mention with associate=true
    const mentionEvent = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate issues",
      ts: "1111111111.111111",
      channel: "C999",
      team: "T99",
      api_app_id: "A99999",
    };

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;
    const mentionTrigger = factory.create(mentionAdapter, mentionEvent);
    const result = await dispatcher.dispatch(mentionTrigger, { associate: true });
    expect(result.kind).toBe("CREATED");

    // Both methods should return the same investigation
    const fromSlackChannel = await repository.findBySlackChannel("C999");
    const fromReusableChannel = await repository.findReusableBySlackChannel("T99", "C999");

    // Both repository queries now resolve the canonical channel association.
    expect(fromSlackChannel.length).toBe(1),
      "findBySlackChannel should include the canonical channel association";
    expect(fromReusableChannel.length).toBe(1),
      "findReusableBySlackChannel should include the canonical channel association";
    expect(fromSlackChannel[0].id).toBe(fromReusableChannel[0].id),
      "Both channel lookups should resolve the same investigation";
  });

  it("findBySlackChannel and findReusableBySlackChannel read the same canonical channel field", async () => {
    // Local seed for this describe block
    const localSeed = async (conversation: ConversationSeed, actor = "U12345"): Promise<Investigation> => {
      return service.createInvestigation({
        title: "Seeded investigation",
        description: "seed",
        severity: "medium",
        trigger: createTrigger(actor, conversation),
        createdBy: actor,
        metadata: contextMetadata(conversation),
      });
    };
    const investigation = await localSeed({ teamId: "T99", channelId: "C999", rootMessageTs: "111.111" });
    const fromSlackChannel = await repository.findBySlackChannel("C999");
    const fromReusableChannel = await repository.findReusableBySlackChannel("T99", "C999");
    expect(fromSlackChannel.map((item) => item.id)).toContain(investigation.id);
    expect(fromReusableChannel.map((item) => item.id)).toContain(investigation.id);
    expect(fromSlackChannel[0]?.id).toBe(fromReusableChannel[0]?.id);
  });
});

describe("Regression Tests: Different Threads Same Channel", () => {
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

  /**
   * REGRESSION TEST #3a: Different Thread Roots in Same Channel = Separate Investigations
   *
   * Two independent thread roots in the same Slack channel should create TWO separate
   * investigations with DIFFERENT IDs. They should not be merged via channel match
   * or empty thread match.
   *
   * Slack structure:
   * - Thread A root: ts = "100.100", NO thread_ts
   * - Thread B root: ts = "200.200", NO thread_ts
   *
   * Each root's ts becomes the thread identifier for its thread.
   *
   * Expected: Each thread root creates its own investigation (created + created)
   * Root mentions use their own message timestamp as the conversation thread
   * identifier, so two unrelated roots remain distinct.
   */
  it("FIXED #3a: Different thread roots in same channel create separate investigations", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    // Thread A root (NO thread_ts - it's a root message)
    const threadARoot = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate thread A issue",
      ts: "100.100",  // This ts IS the thread identifier for Thread A
      channel: "C1",
      // NO thread_ts field!
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerA = factory.create(mentionAdapter, threadARoot);
    const resultA = await dispatcher.dispatch(triggerA, { associate: true });
    expect(resultA.kind).toBe("CREATED");
    const idA = (resultA as TriggerDispatchCreated).investigationId;

    // Thread B root (NO thread_ts - different thread)
    const threadBRoot = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate thread B issue",
      ts: "200.200",  // This ts IS the thread identifier for Thread B
      channel: "C1",
      // NO thread_ts field!
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerB = factory.create(mentionAdapter, threadBRoot);
    const resultB = await dispatcher.dispatch(triggerB, { associate: true });

    // EXPECTED: Separate investigation for different thread root
    // ACTUAL: Both store threadTs = "" and may incorrectly match via empty thread match
    expect(resultB.kind).toBe("CREATED");
    const resultBCreated = resultB as TriggerDispatchCreated;
    expect(resultBCreated.investigationId).not.toBe(idA),
      "Different thread roots must have different investigation IDs";
  });

  /**
   * REGRESSION TEST #3b: Replies in respective threads match their own investigations
   *
   * Thread A reply: thread_ts = "100.100" (Thread A's root ts)
   * Thread B reply: thread_ts = "200.200" (Thread B's root ts)
   *
   * Expected: replyA matches idA via thread, replyB matches idB via thread
   * Replies are matched by the normalized root thread timestamp, not by
   * whichever investigation happens to be newest in the channel.
   */
  it("FIXED #3b: Replies in respective threads match their own investigations", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    // Create Thread A root (ts = "100.100", no thread_ts)
    const threadARoot = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate thread A",
      ts: "100.100",  // Root ts = thread identifier
      channel: "C1",
      // NO thread_ts
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerA = factory.create(mentionAdapter, threadARoot);
    const resultA = await dispatcher.dispatch(triggerA, { associate: true });
    expect(resultA.kind).toBe("CREATED");
    const idA = (resultA as TriggerDispatchCreated).investigationId;

    // Create Thread B root (ts = "200.200", no thread_ts)
    const threadBRoot = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate thread B",
      ts: "200.200",  // Root ts = thread identifier
      channel: "C1",
      // NO thread_ts
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerB = factory.create(mentionAdapter, threadBRoot);
    const resultB = await dispatcher.dispatch(triggerB, { associate: true });
    expect(resultB.kind).toBe("CREATED");
    const idB = (resultB as TriggerDispatchCreated).investigationId;

    // Distinct root timestamps must produce distinct investigation identities.
    expect(idB).not.toBe(idA);

    // Reply in Thread A (thread_ts = Thread A's root ts)
    const replyA = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> follow up in thread A",
      ts: "100.101",
      channel: "C1",
      thread_ts: "100.100",  // Thread A's root ts
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerReplyA = factory.create(mentionAdapter, replyA);
    const resultReplyA = await dispatcher.dispatch(triggerReplyA, { associate: true });

    // Reply in Thread B (thread_ts = Thread B's root ts)
    const replyB = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> follow up in thread B",
      ts: "200.201",
      channel: "C1",
      thread_ts: "200.200",  // Thread B's root ts
      team: "T1",
      api_app_id: "A12345",
    };
    const triggerReplyB = factory.create(mentionAdapter, replyB);
    const resultReplyB = await dispatcher.dispatch(triggerReplyB, { associate: true });

    // EXPECTED: Each reply matches its own thread's investigation
    // ACTUAL: Both may fall back to channel match due to thread matching bug #1
    expect(resultReplyA.kind).toBe("EXISTING_IDEMPOTENT_RESULT");
    expect((resultReplyA as TriggerDispatchExistingIdempotent).investigationId).toBe(idA),
      "Reply in Thread A should match Thread A's investigation";

    expect(resultReplyB.kind).toBe("EXISTING_IDEMPOTENT_RESULT");
    expect((resultReplyB as TriggerDispatchExistingIdempotent).investigationId).toBe(idB),
      "Reply in Thread B should match Thread B's investigation";

    // Cross-thread contamination check
    expect((resultReplyA as TriggerDispatchExistingIdempotent).investigationId).not.toBe(idB);
    expect((resultReplyB as TriggerDispatchExistingIdempotent).investigationId).not.toBe(idA);
  });
});

describe("Regression Tests: Unrelated Main-Channel Messages", () => {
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

  /**
   * REGRESSION TEST #4: Unrelated Main-Channel Messages Must NOT Reuse
   *
   * A main-channel message (no thread_ts, not in any thread) that triggers an
   * investigation should create a new investigation. Another unrelated main-channel
   * message in the SAME channel should NOT silently reuse the first investigation.
   *
   * Main-channel messages are keyed by their own root message timestamp;
   * empty thread identifiers are never used as a shared conversation key.
   */
  it("FIXED #4: Unrelated main-channel messages in same channel create separate investigations", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    // First main-channel message (no thread_ts = not in a thread)
    const msg1 = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate issue alpha",
      ts: "1111111111.111111",
      channel: "C1",
      // No thread_ts field = main channel message
      team: "T1",
      api_app_id: "A12345",
    };
    const trigger1 = factory.create(mentionAdapter, msg1);
    const result1 = await dispatcher.dispatch(trigger1, { associate: true });
    expect(result1.kind).toBe("CREATED");
    const id1 = (result1 as TriggerDispatchCreated).investigationId;

    // Second unrelated main-channel message in SAME channel
    const msg2 = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate issue beta",
      ts: "2222222222.222222",
      channel: "C1",
      // No thread_ts field = main channel message
      team: "T1",
      api_app_id: "A12345",
    };
    const trigger2 = factory.create(mentionAdapter, msg2);
    const result2 = await dispatcher.dispatch(trigger2, { associate: true });

    // Different message timestamp means a separate investigation.
    expect(result2.kind).toBe("CREATED");
    const result2Created = result2 as TriggerDispatchCreated;
    expect(result2Created.investigationId).not.toBe(id1),
      "Unrelated main-channel messages must have different investigation IDs";
  });
});

describe("Regression Tests: Same User Within 30 Minutes Across Channels", () => {
  let service: InvestigationService;
  let repository: IInvestigationRepository;
  let eventBus: InProcessEventBus;
  let timelineService: TimelineService;
  let publishedEvents: IDomainEvent[];

  beforeEach(() => {
    repository = new MemoryRepository();
    eventBus = new InProcessEventBus();
    timelineService = new TimelineService();
    publishedEvents = [];
    const collector: IEventHandler = {
      handle: async (event) => {
        publishedEvents.push(event);
      },
    };
    eventBus.subscribe("*", collector);
    service = new InvestigationService(repository, eventBus, timelineService);
  });

  /**
   * REGRESSION TEST #5: Same User Within 30 Minutes Should NOT Auto-Associate
   *
   * The recent_user fallback (level 3) should only apply when there is NO
   * channel match AND the investigations are genuinely related. It should NOT
   * automatically associate unrelated investigations just because the same user
   * triggered them within 30 minutes, even across different channels.
   *
   * Product requirement: "The application must not automatically associate them
   * merely because the user and time match."
   *
   * Expected: Different channels = different investigations (no auto-association)
   * The association flow deliberately has no same-user/time fallback.
   */
  it("FIXED #5: Same user across different channels is not auto-associated", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    registry.register(new SlackSlashCommandAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    // First investigation in channel C1 via slash command
    const slashEvent = {
      command: "/investigate",
      text: "issue in channel 1",
      user_id: "U12345",
      user_name: "john.doe",
      channel_id: "C1",
      channel_name: "incidents",
      team_id: "T1",
      trigger_id: "1234567890.123456",
      api_app_id: "A12345",
      token: "verification_token",
      response_url: "https://hooks.slack.com/actions/123",
    };
    const slashAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.SlashCommand)!;
    const slashTrigger = factory.create(slashAdapter, slashEvent);
    const slashResult = await dispatcher.dispatch(slashTrigger);
    expect(slashResult.kind).toBe("CREATED");
    const id1 = (slashResult as TriggerDispatchCreated).investigationId;

    // Second investigation by SAME USER in DIFFERENT channel C2 via mention
    // (within 30 minutes - test infrastructure uses fixed time)
    const mentionEvent = {
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate issue in channel 2",
      ts: "2222222222.222222",
      channel: "C2",  // DIFFERENT channel
      team: "T1",
      api_app_id: "A12345",
    };
    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;
    const mentionTrigger = factory.create(mentionAdapter, mentionEvent);
    const mentionResult = await dispatcher.dispatch(mentionTrigger, { associate: true });

    // EXPECTED: Creates new investigation (no channel match in C2)
    // ACTUAL: May incorrectly reuse via recent_user fallback
    expect(mentionResult.kind).toBe("CREATED");
    const mentionCreated = mentionResult as TriggerDispatchCreated;
    expect(mentionCreated.investigationId).not.toBe(id1),
      "Different channels must have different investigation IDs";
  });
});

describe("Regression Tests: Concurrent Creation", () => {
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

  /**
   * REGRESSION TEST #6a: Concurrent Creation Requests for Same Conversation
   *
   * When two concurrent requests arrive for the exact same conversation
   * (same team, channel, thread), only ONE investigation should be created
   * or associated. The system must handle this race condition.
   *
   * This test uses MemoryRepository (in-memory) which cannot simulate true
   * concurrent DB-level race conditions. It tests the service-level logic.
   *
   * Both requests must return the same investigation. The memory repository
   * verifies service coordination; MongoInvestigation.integration.test.ts
   * verifies the cross-process guarantee using the real unique indexes.
   */
  it("coalesces concurrent requests for the same conversation to one investigation", async () => {
    const conversation = { teamId: "T1", channelId: "C1", threadTs: "1710000000.000001" };
    const params = {
      title: "Concurrent Slack thread",
      description: "Same conversation",
      severity: "medium",
      trigger: createTrigger("U1", conversation),
      createdBy: "U1",
      conversation,
    };
    const [first, second] = await Promise.all([
      service.createOrAssociateInvestigation(params),
      service.createOrAssociateInvestigation(params),
    ]);
    expect(first.kind).toBe("created");
    expect(second.kind).toBe("reused");
    expect(first.kind === "created" ? first.investigation.id : "").toBe(
      second.kind === "reused" ? second.investigation.id : "",
    );
    expect((repository as MemoryRepository).allForTest()).toHaveLength(1);
    const created = await repository.findById(
      first.kind === "created"
        ? first.investigation.id
        : second.kind === "reused"
          ? second.investigation.id
          : "",
    );
    expect(created).not.toBeNull();
    const createdInvestigation = created!;
    const creationEvents = timelineService
      .getTimeline(createdInvestigation.id)
      .filter((event) => event.type === TimelineEventType.InvestigationCreated);
    expect(creationEvents).toHaveLength(1);
    expect(createdInvestigation.timelineEventIds).toContain(creationEvents[0]!.id);

    // A later replay must still reuse the same record and the same single
    // durable lifecycle event.
    const replay = await service.createOrAssociateInvestigation(params);
    expect(replay.kind).toBe("reused");
    expect((repository as MemoryRepository).allForTest()).toHaveLength(1);
    expect(
      timelineService
        .getTimeline(createdInvestigation.id)
        .filter((event) => event.type === TimelineEventType.InvestigationCreated),
    ).toHaveLength(1);
  });

  it("repairs a missing creation timeline event when reusing an existing conversation record", async () => {
    const conversation = { teamId: "T1", channelId: "C1", threadTs: "1710000000.000099" };
    const seeded = Investigation.create({
      title: "Existing Slack thread",
      description: "Persisted before timeline recovery",
      severity: "medium",
      trigger: createTrigger("U1", conversation),
      createdBy: "U1",
      metadata: {
        teamId: conversation.teamId,
        channelId: conversation.channelId,
        threadTs: conversation.threadTs,
        rootMessageTs: "",
      },
    });
    seeded.pullEvents();
    await repository.create(seeded);

    const result = await service.createOrAssociateInvestigation({
      title: "Existing Slack thread",
      description: "Replay after partial failure",
      severity: "medium",
      trigger: createTrigger("U1", conversation),
      createdBy: "U1",
      conversation,
    });

    expect(result.kind).toBe("reused");
    const creationEvents = timelineService
      .getTimeline(seeded.id)
      .filter((event) => event.type === TimelineEventType.InvestigationCreated);
    expect(creationEvents).toHaveLength(1);
    expect(seeded.timelineEventIds).toContain(creationEvents[0]!.id);
  });

  // Persistence-level atomicity is exercised in MongoInvestigation.integration.test.ts.
});

describe("Regression Tests: Duplicate Slack Event Delivery (Events API)", () => {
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

  it("extracts the Slack Events API delivery ID and team from the full envelope", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const adapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    const envelope = {
      type: "event_callback",
      team_id: "T12345",
      event_id: "EV1234567890",
      event: {
        type: "app_mention",
        user: "U12345",
        text: "<@U_BOT_ID> investigate duplicate",
        ts: "1111111111.111111",
        channel: "C1",
      },
    };

    const trigger = factory.create(adapter, envelope);
    expect(trigger.metadata.slackEventId).toBe("EV1234567890");
    expect(trigger.metadata.slackTeamId).toBe("T12345");
    expect(trigger.payload.teamId).toBe("T12345");
  });

  it("processes a redelivered Events API event only once, even if the envelope is replayed with altered inner data", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const idempotencyStore = new MemoryIdempotencyStore();
    const dispatcher = new TriggerDispatcher(service, idempotencyStore);
    const adapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    const firstEnvelope = {
      type: "event_callback",
      team_id: "T1",
      event_id: "EV-delivery-1",
      event: {
        type: "app_mention",
        user: "U11111",
        text: "<@U_BOT_ID> investigate duplicate",
        ts: "1111111111.111111",
        channel: "C1",
      },
    };
    const replayedEnvelope = {
      ...firstEnvelope,
      event: {
        ...firstEnvelope.event,
        user: "U22222",
        channel: "C2",
      },
    };

    const first = await dispatcher.dispatch(factory.create(adapter, firstEnvelope), { associate: true });
    const replay = await dispatcher.dispatch(factory.create(adapter, replayedEnvelope), { associate: true });

    expect(first.kind).toBe("CREATED");
    expect(replay.kind).toBe("DUPLICATE_IN_PROGRESS");
    expect((repository as MemoryRepository).allForTest()).toHaveLength(1);
  });

});

describe("Regression Tests: Slack Slash Command Retry Behavior", () => {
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

  /**
   * Slash commands use trigger_id which is a Slack request identifier.
   * It is NOT the same as Events API event_id.
   * 
   * Retry of the SAME slash command (same trigger_id) should be idempotent.
   * Intentional second invocation by user (different trigger_id) should create new investigation.
   */
  it("FIXED #7b: Slack redelivered /investigate slash command is idempotent via trigger_id", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackSlashCommandAdapter());
    const factory = new TriggerFactory();
    const idempotencyStore = new MemoryIdempotencyStore();
    const dispatcher = new TriggerDispatcher(service, idempotencyStore);

    const slashEvent = {
      command: "/investigate",
      text: "checkout API 500s",
      user_id: "U12345",
      user_name: "john.doe",
      channel_id: "C12345",
      channel_name: "incidents",
      team_id: "T12345",
      trigger_id: "1234567890.123456",  // Slack provides trigger_id as unique identifier
      api_app_id: "A12345",
      token: "verification_token",
      response_url: "https://hooks.slack.com/actions/123",
    };

    const slashAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.SlashCommand)!;

    // First delivery
    const trigger1 = factory.create(slashAdapter, slashEvent);
    const result1 = await dispatcher.dispatch(trigger1);
    expect(result1.kind).toBe("CREATED");
    const id1 = (result1 as TriggerDispatchCreated).investigationId;

    // Redelivery (same trigger_id - this is a Slack retry)
    const trigger2 = factory.create(slashAdapter, slashEvent);
    const result2 = await dispatcher.dispatch(trigger2);

    // EXPECTED: Idempotent - no new investigation created (returns DUPLICATE_IN_PROGRESS)
    expect(result2.kind).toBe("DUPLICATE_IN_PROGRESS");
    // Verify no new investigation was created in repository
    const all = await repository.findActive();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(id1);
  });

  /**
   * trigger_id is the stable Slack request identity for retry deduplication;
   * a separate intentional invocation has a different trigger_id.
   */
  it("User intentional second invocation with different trigger_id should create new investigation", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackSlashCommandAdapter());
    const factory = new TriggerFactory();
    const idempotencyStore = new MemoryIdempotencyStore();
    const dispatcher = new TriggerDispatcher(service, idempotencyStore);

    // First invocation
    const slashEvent1 = {
      command: "/investigate",
      text: "checkout API 500s",
      user_id: "U12345",
      user_name: "john.doe",
      channel_id: "C12345",
      channel_name: "incidents",
      team_id: "T12345",
      trigger_id: "1234567890.123456",  // First trigger_id
      api_app_id: "A12345",
      token: "verification_token",
      response_url: "https://hooks.slack.com/actions/123",
    };

    const slashAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.SlashCommand)!;
    const trigger1 = factory.create(slashAdapter, slashEvent1);
    const result1 = await dispatcher.dispatch(trigger1);
    expect(result1.kind).toBe("CREATED");
    const id1 = (result1 as TriggerDispatchCreated).investigationId;

    // Second intentional invocation (user runs /investigate again) - DIFFERENT trigger_id
    const slashEvent2 = {
      ...slashEvent1,
      trigger_id: "9876543210.654321",  // Different trigger_id = intentional new request
    };
    const trigger2 = factory.create(slashAdapter, slashEvent2);
    const result2 = await dispatcher.dispatch(trigger2);

    // Expected: NEW investigation (different trigger_id = intentional)
    expect(result2.kind).toBe("CREATED");
    const result2Created = result2 as TriggerDispatchCreated;
    expect(result2Created.investigationId).not.toBe(id1),
      "Intentional second invocation with different trigger_id should create new investigation";
  });
});

describe("End-to-end: @mention in same thread reuses investigation (thread-only matching)", () => {
  let repository: IInvestigationRepository;
  let eventBus: InProcessEventBus;
  let timelineService: TimelineService;
  let service: InvestigationService;

  beforeEach(() => {
    repository = new MemoryRepository();
    eventBus = new InProcessEventBus();
    timelineService = new TimelineService();
    service = new InvestigationService(repository, eventBus, timelineService);
  });

  it("creates INV-001 via first mention in thread and reuses it on repeated mentions in same thread", async () => {
    const registry = new TriggerRegistry();
    registry.register(new SlackMentionAdapter());
    const factory = new TriggerFactory();
    const dispatcher = new TriggerDispatcher(service);

    const mentionEvent = (threadTs: string, ts: string) => ({
      type: "app_mention",
      user: "U12345",
      text: "<@U_BOT_ID> investigate checkout API failures",
      ts,
      channel: "C12345",
      thread_ts: threadTs,
      team: "T12345",
      api_app_id: "A12345",
    });

    const mentionAdapter = registry.findAdapter(TriggerSource.Slack, TriggerType.Mention)!;

    // First mention in thread "1234567890.123450"
    const firstMention = await dispatcher.dispatch(
      factory.create(mentionAdapter, mentionEvent("1234567890.123450", "1234567890.123450")),
      { associate: true },
    );
    expect(firstMention.kind).toBe("CREATED");
    const firstId = (firstMention as TriggerDispatchCreated).investigationId;
    expect(firstId).toBeTruthy();

    // Second mention in SAME thread - should reuse via thread match
    const secondMention = await dispatcher.dispatch(
      factory.create(mentionAdapter, mentionEvent("1234567890.123450", "1234567890.123451")),
      { associate: true },
    );
    expect(secondMention.kind).toBe("EXISTING_IDEMPOTENT_RESULT");
    expect((secondMention as TriggerDispatchExistingIdempotent).investigationId).toBe(firstId);

    // Third mention in SAME thread - idempotent
    const thirdMention = await dispatcher.dispatch(
      factory.create(mentionAdapter, mentionEvent("1234567890.123450", "1234567890.123452")),
      { associate: true },
    );
    expect(thirdMention.kind).toBe("EXISTING_IDEMPOTENT_RESULT");
    expect((thirdMention as TriggerDispatchExistingIdempotent).investigationId).toBe(firstId);

    // Mention in DIFFERENT thread - should create NEW investigation
    const differentThreadMention = await dispatcher.dispatch(
      factory.create(mentionAdapter, mentionEvent("9999999999.999999", "9999999999.999999")),
      { associate: true },
    );
    expect(differentThreadMention.kind).toBe("CREATED");
    const diffId = (differentThreadMention as TriggerDispatchCreated).investigationId;
    expect(diffId).not.toBe(firstId);

    // Exactly TWO investigations - one per thread
    const all = await repository.findActive();
    expect(all).toHaveLength(2);
  });
});