/**
 * Investigation Domain - Investigation Service
 *
 * The orchestration layer for all investigation operations.
 * This service is the ONLY entry point for modifying Investigation state.
 * Controllers, integrations, and external connectors MUST go through this service.
 *
 * Responsibilities:
 * - Create investigations from triggers
 * - Orchestrate lifecycle transitions
 * - Coordinate with TimelineService for event recording
 * - Persist changes via IInvestigationRepository
 * - Publish domain events via IEventBus
 *
 * Design Rules:
 * - Controllers NEVER modify Investigation directly
 * - Slack NEVER calls AI directly
 * - GitHub NEVER generates runbooks directly
 * - Every integration creates a Trigger → calls this service
 */

import { createHash } from "node:crypto";

import type {
  InvestigationId,
  OrganizationId,
  EvidenceId,
  FindingId,
  RunbookId,
  ReportId,
  TimelineEventId,
  UserId,
  ServiceName,
  Tag,
} from "./types.js";
import type { IEventBus } from "./interfaces.js";
import type { IInvestigationRepository, PendingInvestigationParams } from "./InvestigationRepository.js";
import type {
  IFindingRepository,
  IReportRepository,
  IRunbookReferenceRepository,
} from "./RepositoryInterfaces.js";
import { Investigation, type CreateInvestigationParams } from "./Investigation.js";
import {
  InvestigationStatus,
  InvestigationConcurrencyError,
  MissingIdempotencyTeamError,
} from "./InvestigationStatus.js";
import { TimelineService } from "./TimelineService.js";
import { TimelineEventType } from "./TimelineEventType.js";
import { timelineIdentityForKind } from "./timelineIdentity.js";
import { Finding } from "./Finding.js";
import { InvestigationReport } from "./InvestigationReport.js";
import { RunbookReference } from "./RunbookReference.js";
import type { Trigger } from "./Trigger.js";
import { MembershipLevel } from "../incident/IncidentRoles.js";
import { canPerformInvestigation, InvestigationAuthorizationError, MINIMUM_LEVEL } from "./InvestigationPermissions.js";
import type { InvestigationOperation } from "./InvestigationPermissions.js";

/** Slack conversation context used to associate an investigation. */
export interface ConversationContext {
  readonly teamId?: string;
  readonly channelId?: string;
  readonly threadTs?: string;
  readonly rootMessageTs?: string;
}

export type AssociationLevel = "thread" | "message" | "channel" | "recent_user" | "incident";

export type InvestigationAcquisition =
  | { kind: "reused"; association: AssociationLevel; investigation: Investigation }
  | { kind: "created"; investigation: Investigation }
  | { kind: "needs_choice"; candidates: Investigation[] };

export type PrimaryInvestigationAcquisition = Extract<
  InvestigationAcquisition,
  { kind: "created" | "reused" }
>;

const ASSOCIATION_WINDOW_MS = 30 * 60 * 1000;

/** Resolves a Slack user to their membership level for authorization. */
export interface IMembershipResolver {
  resolveLevel(teamId: string, slackUserId: string): Promise<MembershipLevel>;
}

/** Context passed to mutating operations for authorization. */
export interface InvestigationContext {
  teamId: string;
  actor: string; // Slack user ID
}

/** Parameters for createInvestigation with optional authorization context. */
export interface CreateInvestigationParamsWithAuth extends Omit<CreateInvestigationParams, "context"> {
  context?: InvestigationContext;
}

/**
 * A timeline entry that must be persisted only after the aggregate write it
 * describes has succeeded. `identity` is deterministic so retries and crash
 * replays converge on the same timeline row.
 */
interface TimelineRecord {
  readonly identity: string;
  readonly type: TimelineEventType;
  readonly description: string;
  readonly metadata?: Record<string, unknown>;
}

/**
 * Stable request identity used to detect "same idempotency key, different
 * payload" conflicts. Only business inputs participate: timestamps, generated
 * IDs, and transport metadata are deliberately excluded so a genuine retry of
 * the same request always produces the same fingerprint.
 */
function computeRequestFingerprint(params: {
  title: string;
  description: string;
  severity: string;
  trigger: Trigger;
  incidentId?: string;
}): string {
  const canonical = JSON.stringify({
    title: params.title,
    description: params.description,
    severity: params.severity,
    triggerSource: params.trigger.source,
    triggerType: params.trigger.type,
    triggerActor: params.trigger.actor,
    incidentId: params.incidentId ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export class InvestigationService {
  constructor(
    private readonly _repository: IInvestigationRepository,
    private readonly _eventBus: IEventBus,
    private readonly _timelineService: TimelineService,
    private readonly _findingRepository?: IFindingRepository,
    private readonly _reportRepository?: IReportRepository,
    private readonly _runbookReferenceRepository?: IRunbookReferenceRepository,
    private readonly _membershipResolver?: IMembershipResolver,
  ) {}

  /**
   * Checks if the actor has permission to perform an operation.
   * If no membership resolver is configured, all operations are allowed (backward compatibility).
   */
  private async authorize(context: InvestigationContext | undefined, operation: InvestigationOperation): Promise<void> {
    if (!this._membershipResolver || !context) return;
    const level = await this._membershipResolver.resolveLevel(context.teamId, context.actor);
    if (!canPerformInvestigation(level, operation)) {
      throw new InvestigationAuthorizationError(operation, MINIMUM_LEVEL[operation], level);
    }
  }

  // ===========================
  //  Investigation Lifecycle
  // ===========================

  /**
   * Creates a new Investigation from a Trigger.
   * This is the primary entry point for all integrations.
   *
   * Flow:
   * 1. Integration creates a Trigger
   * 2. Integration calls createInvestigation(trigger)
   * 3. Investigation is persisted in Draft status
   * 4. Domain events are published
   * 5. Investigation ID is returned
   *
   * If an idempotencyKey is provided and an investigation already exists with
   * that key, the existing investigation is returned instead of creating a duplicate.
   */
  async createInvestigation(params: {
    title: string;
    description: string;
    severity: string;
    trigger: Trigger;
    createdBy: UserId;
    organizationId?: OrganizationId;
    affectedServices?: ServiceName[];
    tags?: Tag[];
    metadata?: Record<string, unknown>;
    /** Explicit link to the owning incident (primary investigation). */
    incidentId?: string;
    /** Optional idempotency key to prevent duplicate creation on retry. */
    idempotencyKey?: string;
    /** Authorization context (teamId + actor). Optional if no membership resolver configured. */
    context?: InvestigationContext;
  }): Promise<Investigation> {
    await this.authorize(params.context, "create");

    if (params.idempotencyKey) {
      return this.createIdempotentInvestigation(params, params.idempotencyKey);
    }

    const investigation = Investigation.create(params);

    // Persistence wins before the timeline write: a crash can leave an
    // investigation without its creation entry, but never a lifecycle entry
    // for an investigation that was not saved.
    await this._repository.create(investigation);
    await this.ensureCreatedTimeline(investigation);
    await this.publishEvents(investigation);

    return investigation;
  }

  /**
   * Creates (or reuses) an investigation identified by a tenant-scoped
   * idempotency key. The unique index is the arbiter - there is deliberately
   * no read-before-write, because a losing contender must never surface a raw
   * duplicate-key error or create a second document.
   */
  private async createIdempotentInvestigation(
    params: {
      title: string;
      description: string;
      severity: string;
      trigger: Trigger;
      createdBy: UserId;
      organizationId?: OrganizationId;
      affectedServices?: ServiceName[];
      tags?: Tag[];
      metadata?: Record<string, unknown>;
      incidentId?: string;
      context?: InvestigationContext;
    },
    idempotencyKey: string,
  ): Promise<Investigation> {
    const teamId = params.context?.teamId;
    if (!teamId) {
      throw new MissingIdempotencyTeamError();
    }

    const fingerprint = computeRequestFingerprint(params);
    const createParams: PendingInvestigationParams = {
      title: params.title,
      description: params.description,
      severity: params.severity,
      trigger: params.trigger,
      createdBy: params.createdBy,
      ...(params.organizationId ? { organizationId: params.organizationId } : {}),
      ...(params.affectedServices ? { affectedServices: params.affectedServices } : {}),
      ...(params.tags ? { tags: params.tags } : {}),
      ...(params.metadata ? { metadata: params.metadata } : {}),
      ...(params.incidentId ? { incidentId: params.incidentId } : {}),
      idempotencyKey,
      requestFingerprint: fingerprint,
    };

    const { investigation, created } = await this._repository.createOrFindByIdempotencyKey(
      teamId,
      idempotencyKey,
      fingerprint,
      createParams,
    );

    // Reuse paths converge on exactly one durable creation entry.
    await this.ensureCreatedTimeline(investigation);

    if (created) {
      await this.publishEvents(investigation);
    }

    return investigation;
  }

  /**
   * Creates or reuses the unique primary investigation for an incident.
   * Persistence wins before timeline writes, so a concurrent losing worker
   * cannot leave an orphan lifecycle event for a document that was not saved.
   */
  async createOrFindPrimaryInvestigation(params: {
    title: string;
    description: string;
    severity: string;
    trigger: Trigger;
    createdBy: UserId;
    organizationId?: OrganizationId;
    affectedServices?: ServiceName[];
    tags?: Tag[];
    metadata?: Record<string, unknown>;
    teamId: string;
    incidentId: string;
  }): Promise<PrimaryInvestigationAcquisition> {
    if (!params.teamId.trim() || !params.incidentId.trim()) {
      throw new Error("teamId and incidentId are required for a primary investigation");
    }

    const candidate = Investigation.create({
      ...params,
      incidentId: params.incidentId,
      metadata: {
        ...(params.metadata ?? {}),
        teamId: params.teamId,
        incidentId: params.incidentId,
      },
    });
    const result = await this._repository.createOrFindByIncident(candidate, {
      teamId: params.teamId,
      incidentId: params.incidentId,
    });

    await this.ensureCreatedTimeline(result.investigation);
    if (result.created) {
      await this.publishEvents(result.investigation);
      return { kind: "created", investigation: result.investigation };
    }
    return { kind: "reused", association: "incident", investigation: result.investigation };
  }

  /**
   * Creates or reuses an investigation for an investigation-intent request
   * (a @RunbookAI investigate mention or the "Investigate with RunbookAI"
   * shortcut). The association flow lives HERE - never in Slack handlers or
   * adapters - so both entry points share exactly the same logic.
   *
   * Matching order for REUSABLE investigations (not Resolved/Completed/Archived):
   *   1. teamId + channelId + threadTs  (exact conversation thread)
   *
   * Primary investigations (created via IncidentProvisioningWorkflow) are
   * explicitly linked via `incidentId` and do NOT use this association logic.
   *
   * For non-primary investigations (mentions, shortcuts):
   * - Only exact thread match is used (Level 1)
   * - NO channel-level fallback (removed: was Level 2)
   * - NO user-level fallback (removed: was Level 3)
   *
   * If a single candidate matches it is reused (idempotent - repeated calls
   * return the same investigation and emit no duplicate events/timeline).
   * If multiple candidates match, the caller must ask the user to choose.
   * If nothing matches, a new investigation is created.
   */
  async createOrAssociateInvestigation(params: {
    title: string;
    description: string;
    severity: string;
    trigger: Trigger;
    createdBy: UserId;
    organizationId?: OrganizationId;
    affectedServices?: ServiceName[];
    tags?: Tag[];
    metadata?: Record<string, unknown>;
    conversation?: ConversationContext;
    /** Authorization context (teamId + actor). Optional if no membership resolver configured. */
    context?: InvestigationContext;
  }): Promise<InvestigationAcquisition> {
    await this.authorize(params.context, "associate_conversation");

    const conversation = params.conversation;
    if (!conversation || !conversation.channelId) {
      const investigation = await this.createInvestigation(params);
      return { kind: "created", investigation };
    }

    const teamId = conversation.teamId ?? "";
    const channelId = conversation.channelId;
    const threadTs = conversation.threadTs ?? "";

    // Level 1 ONLY: exact conversation match.
    //
    // Strategy:
    // 1. For messages WITH a thread (non-empty threadTs): match by (teamId, channelId, threadTs)
    // 2. For main-channel messages (empty threadTs): match by (teamId, channelId, rootMessageTs)
    //    This ensures idempotence for the same message while preventing unrelated messages
    //    in the same channel from incorrectly matching.
    //
    // Primary investigations use explicit incidentId linking, not conversation heuristics.
    const hasThread = threadTs && threadTs.trim().length > 0;

    if (hasThread) {
      // Thread-based matching: same thread = same investigation
      const threadCandidates = await this._repository.findReusableBySlackThread(
        teamId,
        channelId,
        threadTs,
      );
      if (threadCandidates.length === 1) {
        const investigation = threadCandidates[0]!;
        await this.ensureCreatedTimeline(investigation);
        return { kind: "reused", association: "thread", investigation };
      }
      if (threadCandidates.length > 1) {
        return { kind: "needs_choice", candidates: threadCandidates };
      }
    } else {
      // Main-channel message matching: use rootMessageTs for idempotence
      // Same root message ts = same investigation (idempotent duplicate)
      // Different root message ts = different conversation (BUG #4 fix)
      if (conversation.rootMessageTs) {
        const messageCandidates = await this._repository.findReusableByMessageTs(
          teamId,
          channelId,
          conversation.rootMessageTs,
        );
        if (messageCandidates.length === 1) {
          const investigation = messageCandidates[0]!;
          await this.ensureCreatedTimeline(investigation);
          return { kind: "reused", association: "message", investigation };
        }
        if (messageCandidates.length > 1) {
          return { kind: "needs_choice", candidates: messageCandidates };
        }
      }
    }

    // Events without a root timestamp cannot be safely deduplicated at the
    // conversation layer. Keep their prior create behavior, but normalize the
    // canonical metadata fields for future lookup.
    if (!hasThread && !conversation.rootMessageTs) {
      const investigation = await this.createInvestigation({
        ...params,
        metadata: {
          ...(params.metadata ?? {}),
          teamId,
          channelId,
          threadTs: "",
          rootMessageTs: "",
        },
      });
      return { kind: "created", investigation };
    }

    // Nothing matched - atomically claim the conversation identity while
    // creating. The unique repository primitive closes the race between the
    // lookup above and create under concurrent Slack deliveries.
    const conversationKey = buildConversationKey({ teamId, channelId, threadTs, rootMessageTs: conversation.rootMessageTs ?? "" });
    return this.createOrFindConversationInvestigation(
      params,
      {
        conversationKey,
        teamId,
        channelId,
        ...(hasThread ? { threadTs } : {}),
        ...(!hasThread && conversation.rootMessageTs ? { rootMessageTs: conversation.rootMessageTs } : {}),
      },
      hasThread ? "thread" : "message",
    );
  }

  /**
   * Starts an investigation by transitioning from Draft to CollectingEvidence.
   */
  async startInvestigation(
    investigationId: InvestigationId,
    startedBy?: UserId,
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.beginEvidenceCollection(startedBy);
      return this.buildStatusTimeline(inv);
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  /**
   * Transitions an investigation to a target status.
   * Validates that the transition is legal before applying it.
   */
  async changeStatus(
    investigationId: InvestigationId,
    targetStatus: InvestigationStatus,
    startedBy?: UserId,
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      switch (targetStatus) {
        case InvestigationStatus.CollectingEvidence:
          inv.beginEvidenceCollection(startedBy);
          break;
        case InvestigationStatus.Analyzing:
          inv.beginAnalysis();
          break;
        case InvestigationStatus.GeneratingFindings:
          inv.generateFindings();
          break;
        case InvestigationStatus.GeneratingRunbook:
          inv.generateRunbook();
          break;
        case InvestigationStatus.WaitingApproval:
          inv.approve();
          break;
        case InvestigationStatus.Completed:
          inv.complete();
          break;
        case InvestigationStatus.Archived:
          inv.archive();
          break;
        default:
          throw new Error(`Cannot transition to status "${targetStatus}" via changeStatus`);
      }
      return this.buildStatusTimeline(inv);
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Resolution
  // ===========================

  /**
   * Marks an investigation as Resolved by a human.
   *
   * Records who resolved it, when, and adds a timeline entry.
   * Resolution is NOT archival - the investigation stays available for
   * runbook generation, which happens AFTER resolution.
   */
  async resolveInvestigation(
    investigationId: InvestigationId,
    resolvedBy: UserId,
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.resolve(resolvedBy);
      const identity = this.mutationIdentity("resolved", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.Resolved,
        description: `Investigation resolved by ${resolvedBy}`,
        metadata: { resolvedBy },
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Reopen
  // ===========================

  /**
   * Reopens a Resolved investigation so work can resume.
   *
   * Only valid when the investigation is currently Resolved - anything else
   * throws (no state is mutated). Records who reopened it, when, and adds a
   * timeline entry. Emits an InvestigationReopened domain event.
   */
  async reopenInvestigation(
    investigationId: InvestigationId,
    reopenedBy: UserId,
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.reopen(reopenedBy);
      const identity = this.mutationIdentity("reopened", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.Reopened,
        description: `Investigation reopened by ${reopenedBy}`,
        metadata: { reopenedBy },
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Metadata Management
  // ===========================

  /**
   * Updates a single metadata key on an investigation and persists it.
   * Used to record integration references (e.g., the Slack incident card ts).
   */
  async updateInvestigationMetadata(
    investigationId: InvestigationId,
    key: string,
    value: unknown,
  ): Promise<Investigation> {
    const { investigation } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.updateMetadata(key, value);
    });
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Evidence Management
  // ===========================

  /**
   * Attaches an evidence reference to an investigation.
   * The evidence itself is stored by the evidence collector system.
   * The investigation only holds the reference ID.
   */
  async attachEvidence(
    investigationId: InvestigationId,
    evidenceId: EvidenceId,
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.attachEvidence(evidenceId);
      const identity = this.mutationIdentity("evidence", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.EvidenceAdded,
        description: `Evidence ${evidenceId} attached`,
        metadata: { evidenceId },
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Timeline Management
  // ===========================

  /**
   * Records a custom timeline event for an investigation.
   * Used for external integrations to add their own timeline entries.
   */
  async addTimelineEvent(
    investigationId: InvestigationId,
    params: {
      type: TimelineEventType;
      description: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      const identity = this.mutationIdentity("timeline", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: params.type,
        description: params.description,
        ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    return investigation;
  }

  // ===========================
  //  Finding Management
  // ===========================

  /**
   * Creates a Finding and attaches it to the investigation.
   * Returns both the investigation and the created finding.
   */
  async addFinding(
    investigationId: InvestigationId,
    findingParams: {
      title: string;
      summary: string;
      confidence: number;
      reasoning: string;
      recommendation: string;
      relatedEvidence?: EvidenceId[];
    },
  ): Promise<{ investigation: Investigation; finding: Finding }> {
    const finding = Finding.create(findingParams);
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.addFinding(finding.id, {
        title: findingParams.title,
        confidence: findingParams.confidence,
      });

      const identity = this.mutationIdentity("finding", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.FindingAdded,
        description: `Finding "${findingParams.title}" added`,
        metadata: { findingId: finding.id, confidence: findingParams.confidence },
      } satisfies TimelineRecord;
    });

    if (this._findingRepository) {
      try {
        await this._findingRepository.create(finding, investigationId);
      } catch (error) {
        console.error("[InvestigationService] Finding persist failed after aggregate write", {
          investigationId,
          findingId: finding.id,
          error: String(error),
        });
      }
    }
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);

    return { investigation, finding };
  }

  // ===========================
  //  Runbook Management
  // ===========================

  /**
   * Creates a RunbookReference and attaches it to the investigation.
   * The actual runbook content is managed externally.
   */
  async attachRunbook(
    investigationId: InvestigationId,
    params: {
      githubUrl?: string;
    } = {},
  ): Promise<{ investigation: Investigation; runbook: RunbookReference }> {
    const runbook = params.githubUrl
      ? RunbookReference.create({ githubUrl: params.githubUrl })
      : RunbookReference.create();
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.attachRunbook(runbook.id);
      const identity = this.mutationIdentity("runbook", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.RunbookGenerated,
        description: `Runbook ${runbook.id} attached`,
        metadata: { runbookId: runbook.id, githubUrl: params.githubUrl },
      } satisfies TimelineRecord;
    });

    if (this._runbookReferenceRepository) {
      try {
        await this._runbookReferenceRepository.create(runbook, investigationId);
      } catch (error) {
        console.error("[InvestigationService] Runbook persist failed after aggregate write", {
          investigationId,
          runbookId: runbook.id,
          error: String(error),
        });
      }
    }
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);

    return { investigation, runbook };
  }

  // ===========================
  //  Report Management
  // ===========================

  /**
   * Generates and attaches an investigation report.
   * Compiles timeline, evidence, findings, and recommendations into a report.
   */
  async generateReport(
    investigationId: InvestigationId,
    reportParams: {
      summary: string;
      recommendations: string[];
    },
  ): Promise<{ investigation: Investigation; report: InvestigationReport }> {
    let generatedReport: InvestigationReport;
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      const timelineDescriptions = this._timelineService
        .getTimeline(inv.id)
        .map((e) => e.description);

      generatedReport = InvestigationReport.create({
        investigationId: inv.id,
        summary: reportParams.summary,
        timeline: timelineDescriptions,
        evidenceSummary: [...inv.evidenceIds],
        findings: [...inv.findingIds],
        recommendations: reportParams.recommendations,
        runbookReference: inv.runbookId,
      });

      inv.attachReport(generatedReport.id);

      const identity = this.mutationIdentity("report", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.ReportGenerated,
        description: "Investigation report generated",
        metadata: { reportId: generatedReport.id },
      } satisfies TimelineRecord;
    });

    if (this._reportRepository) {
      try {
        await this._reportRepository.create(generatedReport!);
      } catch (error) {
        console.error("[InvestigationService] Report persist failed after aggregate write", {
          investigationId,
          reportId: generatedReport!.id,
          error: String(error),
        });
      }
    }
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);

    return { investigation, report: generatedReport! };
  }

  // ===========================
  //  Completion & Archival
  // ===========================

  /**
   * Completes an investigation. Transitions to Completed status.
   */
  async complete(investigationId: InvestigationId): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.complete();
      const identity = this.mutationIdentity("completed", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.Completed,
        description: "Investigation completed",
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  /**
   * Archives an investigation. Transitions to Archived status.
   */
  async archive(investigationId: InvestigationId): Promise<Investigation> {
    const { investigation, result: timeline } = await this.mutateWithRetry(investigationId, (inv) => {
      inv.archive();
      const identity = this.mutationIdentity("archived", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.Archived,
        description: "Investigation archived",
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(investigation.id, timeline);
    await this.publishEvents(investigation);
    return investigation;
  }

  // ===========================
  //  Query Methods
  // ===========================

  /**
   * Retrieves an investigation by ID. Throws if not found.
   */
  async getInvestigation(investigationId: InvestigationId): Promise<Investigation> {
    return this.loadInvestigation(investigationId);
  }

  /**
   * Returns the single primary investigation linked to an incident, or null.
   * Provisioning uses this before creating an investigation so a retry after
   * a crash (or a duplicate create racing the unique index) reuses the
   * original resource instead of creating a second one.
   */
  async findPrimaryInvestigation(teamId: string, incidentId: string): Promise<Investigation | null> {
    return this._repository.findByIncidentId(teamId, incidentId);
  }

  /**
   * Returns the full timeline for an investigation.
   */
  async getTimeline(investigationId: InvestigationId) {
    const investigation = await this.loadInvestigation(investigationId);
    return this._timelineService.getTimeline(investigation.id);
  }

  /**
   * Returns all active investigations (not completed or archived).
   */
  async getActiveInvestigations(): Promise<Investigation[]> {
    return this._repository.findActive();
  }

  /**
   * Finds the most recent investigation linked to a Slack conversation.
   * Matches on the slackChannelId metadata captured by the trigger adapters.
   * If a threadTs is provided, prefers investigations created inside that
   * exact thread, otherwise falls back to the channel-level match.
   */
  async findBySlackContext(
    channelId: string,
    threadTs?: string,
  ): Promise<Investigation | undefined> {
    const investigations = await this._repository.findBySlackChannel(channelId);
    if (investigations.length === 0) {
      return undefined;
    }

    if (threadTs && threadTs.trim().length > 0) {
      const inThread = investigations.find(
        (inv) => inv.metadata.threadTs === threadTs,
      );
      if (inThread) {
        return inThread;
      }
    }

    return investigations[0];
  }

  /**
   * Returns all investigations with the given status.
   */
  async getInvestigationsByStatus(status: InvestigationStatus): Promise<Investigation[]> {
    return this._repository.findByStatus(status);
  }

  // ===========================
  //  Private Helpers
  // ===========================

  /** Ensures exactly one durable InvestigationCreated timeline event exists. */
  private async ensureCreatedTimeline(investigation: Investigation): Promise<void> {
    try {
      const timelineEvents = await this._timelineService.hydrate(investigation.id);
      const existing = timelineEvents.find((event) => event.type === TimelineEventType.InvestigationCreated);
      const timelineEvent = existing ?? (await this._timelineService.recordIdempotent(
        {
          investigationId: investigation.id,
          type: TimelineEventType.InvestigationCreated,
          description: `Investigation "${investigation.title}" created with severity ${investigation.severity}`,
          metadata: { triggerSource: investigation.trigger.source },
        },
        "investigation-created",
      ));

      if (!investigation.timelineEventIds.includes(timelineEvent.id)) {
        await this.attachTimelineEvent(investigation.id, timelineEvent.id);
        // No need to publish events - this is a maintenance fix, not a user action
        // The updated investigation is not used further in this flow
      }
    } catch (error) {
      // The investigation is already persisted; relay redelivery of the
      // InvestigationCreated event repairs the timeline without a caller retry.
      console.error(
        "[InvestigationService] Creation timeline repair failed after persist",
        { investigationId: investigation.id, error: String(error) },
      );
    }
  }

  /**
   * Attaches a timeline event ID to the aggregate, re-checking the freshly
   * loaded version on every attempt. Unlike a blind mutateWithRetry, an
   * already-attached ID is a no-op, so concurrent reuse paths converge without
   * burning version increments or exhausting the retry budget.
   */
  private async attachTimelineEvent(
    investigationId: InvestigationId,
    timelineEventId: TimelineEventId,
  ): Promise<void> {
    const maxAttempts = 10;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const investigation = await this.loadInvestigation(investigationId);
      if (investigation.timelineEventIds.includes(timelineEventId)) {
        return;
      }

      investigation.addTimelineEvent(timelineEventId);
      try {
        await this._repository.update(investigation);
        return;
      } catch (error) {
        lastError = error as Error;
        if (error instanceof InvestigationConcurrencyError) {
          const delay = 50 * Math.pow(2, attempt - 1) + Math.random() * 50;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }

    throw lastError;
  }

  /**
   * Builds a non-primary investigation and persists it through the repository's
   * atomic conversation identity primitive. A losing concurrent request
   * returns the winning investigation without publishing duplicate events.
   */
  private async createOrFindConversationInvestigation(
    params: {
      title: string;
      description: string;
      severity: string;
      trigger: Trigger;
      createdBy: UserId;
      organizationId?: OrganizationId;
      affectedServices?: ServiceName[];
      tags?: Tag[];
      metadata?: Record<string, unknown>;
    },
    identity: {
      conversationKey: string;
      teamId: string;
      channelId: string;
      threadTs?: string;
      rootMessageTs?: string;
    },
    association: "thread" | "message",
  ): Promise<InvestigationAcquisition> {
    const metadata = {
      ...(params.metadata ?? {}),
      teamId: identity.teamId,
      channelId: identity.channelId,
      threadTs: identity.threadTs ?? "",
      rootMessageTs: identity.rootMessageTs ?? "",
      conversationKey: identity.conversationKey,
    };

    const candidate = Investigation.create({ ...params, metadata });
    const result = await this._repository.createOrFindByConversation(candidate, identity);
    const investigation = result.investigation;

    // Every contender may reach this point, and a retry may find a document
    // created just before a process crash. The deterministic timeline event
    // identity makes this safe for both concurrent requests and recovery.
    await this.ensureCreatedTimeline(investigation);

    if (!result.created) {
      return { kind: "reused", association, investigation };
    }

    await this.publishEvents(investigation);
    return { kind: "created", investigation };
  }

  /**
   * Loads an investigation or throws if not found.
   */
  private async loadInvestigation(id: InvestigationId): Promise<Investigation> {
    const investigation = await this._repository.findById(id);
    if (!investigation) {
      throw new Error(`Investigation not found: ${id}`);
    }
    return investigation;
  }

  /**
   * Retries a mutation on optimistic concurrency conflict.
   * Reloads the aggregate, reapplies the mutation, and retries up to 5 times
   * with exponential backoff + jitter. Throws the last conflict if exhausted.
   */
  private async mutateWithRetry<T>(
    investigationId: InvestigationId,
    mutate: (investigation: Investigation) => T,
    maxAttempts = 5,
    baseDelayMs = 50,
  ): Promise<{ investigation: Investigation; result: T }> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const investigation = await this.loadInvestigation(investigationId);
      const result = mutate(investigation);
      try {
        await this._repository.update(investigation);
        return { investigation, result };
      } catch (error) {
        lastError = error as Error;
        if (error instanceof InvestigationConcurrencyError) {
          // Exponential backoff with jitter: base * 2^(attempt-1) + random(0, base)
          const delay = baseDelayMs * Math.pow(2, attempt - 1) + Math.random() * baseDelayMs;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  /**
   * Deterministic identity for the timeline entry of the write that advanced
   * the aggregate to `nextVersion`. Optimistic concurrency guarantees exactly
   * one write per version, so this names one logical event while staying stable
   * across the service's internal retries. Uses the SAME helper as
   * TimelineHandler so redelivery cannot create a second row.
   */
  private mutationIdentity(kind: string, nextVersion: number, index?: number | string): string {
    return timelineIdentityForKind(kind, nextVersion, index);
  }

  /** The timeline event ID the aggregate stores before persistence. */
  private timelineEventId(investigationId: InvestigationId, identity: string): TimelineEventId {
    return `${investigationId}:${identity}` as TimelineEventId;
  }

  /**
   * Persists a timeline entry after the aggregate write succeeded.
   * Best-effort: the aggregate is already durable, so a timeline failure is
   * logged and repaired by relay redelivery of the same pending event (the
   * shared identity makes that an idempotent upsert). It must never make the
   * caller retry the mutation.
   */
  private async recordTimeline(
    investigationId: InvestigationId,
    record: TimelineRecord,
  ): Promise<void> {
    try {
      await this._timelineService.recordIdempotent(
        {
          investigationId,
          type: record.type,
          description: record.description,
          ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
        },
        record.identity,
      );
    } catch (error) {
      console.error(
        "[InvestigationService] Timeline write failed after persist; relay will repair",
        { investigationId, identity: record.identity, error: String(error) },
      );
    }
  }

  /** Builds the status-change timeline record and reserves its deterministic ID. */
  private buildStatusTimeline(investigation: Investigation): TimelineRecord {
    const identity = this.mutationIdentity("status", investigation.version + 1);
    investigation.addTimelineEvent(this.timelineEventId(investigation.id, identity));
    return {
      identity,
      type: TimelineEventType.StatusChanged,
      description: `Status changed to ${investigation.status}`,
      metadata: { status: investigation.status },
    };
  }

  /**
   * Fast-path delivery of events already persisted in pendingEvents.
   * Best-effort: a subscriber failure is logged, the durable pending event is
   * left for the relay, and the caller is never failed. Each successfully
   * delivered event is removed from pendingEvents by event id.
   */
  private async publishEvents(investigation: Investigation): Promise<void> {
    const events = investigation.peekEvents();
    if (events.length === 0) return;

    try {
      for (const event of events) {
        try {
          await this._eventBus.publish(event);
          await this._repository.removePendingEvents(investigation.id, [event.eventId]);
        } catch (error) {
          console.error(
            "[InvestigationService] Fast-path event delivery failed; relay will retry",
            {
              investigationId: investigation.id,
              eventId: event.eventId,
              eventType: event.eventType,
              error: String(error),
            },
          );
        }
      }
    } finally {
      // The call is over either way; relay owns anything still pending.
      investigation.pullEvents();
    }
  }

  /**
   * Links a reused investigation to the triggering conversation when it is
   * NOT already associated with that exact conversation. Idempotent: an
   * already-associated investigation is returned untouched (no domain event,
   * no timeline entry, no write). A newly-associated conversation emits ONE
   * ConversationAssociated domain event and ONE timeline entry.
   */
  private async ensureAssociated(
    investigation: Investigation,
    conversation: ConversationContext,
    userId: string,
    level: AssociationLevel,
  ): Promise<void> {
    const alreadyAssociated =
      String(investigation.metadata.channelId ?? "") === (conversation.channelId ?? "") &&
      String(investigation.metadata.teamId ?? "") === (conversation.teamId ?? "") &&
      String(investigation.metadata.threadTs ?? "") === (conversation.threadTs ?? "");

    if (alreadyAssociated) {
      return;
    }

    const { investigation: updated, result: timeline } = await this.mutateWithRetry(investigation.id, (inv) => {
      inv.associateConversation({ ...conversation, userId, level });
      const identity = this.mutationIdentity("associated", inv.version + 1);
      inv.addTimelineEvent(this.timelineEventId(inv.id, identity));
      return {
        identity,
        type: TimelineEventType.Associated,
        description: `Linked to Slack conversation (via ${level} match)`,
        metadata: {
          level,
          teamId: conversation.teamId ?? "",
          channelId: conversation.channelId ?? "",
          threadTs: conversation.threadTs ?? "",
          rootMessageTs: conversation.rootMessageTs ?? "",
        },
      } satisfies TimelineRecord;
    });
    await this.recordTimeline(updated.id, timeline);
    await this.publishEvents(updated);
  }
}


function buildConversationKey(params: {
  teamId: string;
  channelId: string;
  threadTs: string;
  rootMessageTs: string;
}): string {
  const kind = params.threadTs.trim() ? "thread" : "message";
  const timestamp = kind === "thread" ? params.threadTs.trim() : params.rootMessageTs.trim();
  if (!timestamp) throw new Error("A Slack threadTs or rootMessageTs is required for conversation identity");
  const canonical = [params.teamId, params.channelId, kind, timestamp].join("\u0000");
  return createHash("sha256").update(canonical).digest("hex");
}
