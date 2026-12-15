/**
 * Incident Provisioning Workflow - Durable orchestration for incident creation.
 *
 * This is the SINGLE provisioning entry point for ALL sources:
 * - Slack `/inc` command
 * - REST API POST /api/incidents
 * - Future trusted integrations (GitHub, PagerDuty, etc.)
 *
 * Workflow State Machine:
 *   REQUEST_ACCEPTED → INCIDENT_CREATED → CHANNEL_PROVISIONING
 *                                          → INVESTIGATION_CREATED → COMPLETED
 *                              ↓                      ↓
 *                          RETRYABLE              RETRYABLE
 *                              ↓
 *                         (resume with same key)
 *
 * Key guarantees:
 * - Exactly one logical operation per (teamId, operation, idempotencyKey)
 * - A logical operation is permanent; the execution lease is temporary
 * - Retry with the same key RESUMES the existing workflow, never creates one
 * - Completed stages/resources are skipped and IDs are preserved
 * - Recoverable failures become RETRYABLE; FAILED is terminal
 * - Same key + different payload is a typed CONFLICT
 * - State writes are versioned AND fenced by the execution-lease token
 */
import { createHash, randomUUID } from "node:crypto";
import { clearInterval, setInterval } from "node:timers";

import type {
  IncidentId,
  TeamId,
  SlackUserId,
  SlackChannelId,
  MessageTs,
  IdempotencyKey,
  OrganizationId,
} from "./types.js";
import { Incident, type DeclareIncidentParams } from "./Incident.js";
import { IncidentSeverity } from "./IncidentSeverity.js";
import type { IMembershipResolver } from "./IncidentRepository.js";
import { IncidentChannelConflictError } from "./IncidentRepository.js";
import { IncidentAuthorizationError } from "./IncidentPermissions.js";
import { MembershipLevel, levelAtLeast } from "./IncidentRoles.js";
import type { InvestigationService } from "../investigation/InvestigationService.js";
import type { Trigger } from "../investigation/Trigger.js";
import { TriggerSource } from "../investigation/TriggerSource.js";
import { TriggerType } from "../investigation/TriggerType.js";
import type { UserId } from "../investigation/types.js";
import { buildChannelName } from "../../slack/SlackChannelManager.js";
import type { ChannelClientLike } from "../../slack/SlackChannelManager.js";
import { logger } from "../../observability/logger.js";

// Type alias for the incident return type (Incident has private constructor, use Props-based typing)
type IncidentLike = Incident;

/** Logical operation name used in the idempotency identity. */
export const PROVISIONING_OPERATION = "incident.provision";

/** A provider identity that can be mapped to exactly one internal incident. */
export interface ProvisioningExternalIdentity {
  readonly provider: string;
  readonly providerAccountId: string;
  readonly externalIncidentId: string;
}

/**
 * `Map<provider, externalIncidentId>` is retained as a compatibility input
 * for existing callers. New integrations should provide the fully scoped
 * array form so multiple accounts from the same provider remain distinct.
 */
export type ProvisioningExternalIdentities =
  | ReadonlyMap<string, string>
  | readonly ProvisioningExternalIdentity[];

/** Serializable request snapshot stored in MongoDB (never stores a Slack client). */
export type PersistedProvisionIncidentParams = Omit<
  ProvisionIncidentParams,
  "slackClient" | "externalIdentities"
> & {
  readonly externalIdentities?: readonly ProvisioningExternalIdentity[];
};

/**
 * Input parameters for provisioning an incident.
 * All entry points (Slack, REST, integrations) normalize to this shape.
 */
export interface ProvisionIncidentParams {
  /** Team/workspace identifier */
  readonly teamId: TeamId;
  /** Organization identifier (optional, for multi-org support) */
  readonly organizationId?: OrganizationId;
  /** Incident title (required) */
  readonly title: string;
  /** Optional description */
  readonly description?: string;
  /** Incident type/category */
  readonly incidentType?: string;
  /** Affected service */
  readonly affectedService?: string;
  /** Severity level */
  readonly severity?: IncidentSeverity;
  /** Reporter's Slack user ID */
  readonly reporterId: SlackUserId;
  /** Origin channel where the incident was reported (for context) */
  readonly originChannelId?: SlackChannelId | null;
  /** Origin message timestamp */
  readonly originMessageTs?: MessageTs | null;
  /** Idempotency key for exactly-once logical operations */
  readonly idempotencyKey?: IdempotencyKey;
  /** Correlation ID for tracing */
  readonly correlationId: string;
  /** Actor performing the action (for authorization) */
  readonly actor: SlackUserId;
  /** Provisional commander (system-configured default) */
  readonly defaultCommanderId?: SlackUserId;
  /** External identity mappings for correlation. */
  readonly externalIdentities?: ProvisioningExternalIdentities;
  /** Trigger that initiated this provisioning (for investigation linking) */
  readonly trigger?: Trigger;
  /** Slack client for channel provisioning (required for Slack entry points) */
  readonly slackClient?: ChannelClientLike;
}

/**
 * Persisted workflow status.
 *
 * RETRYABLE means an execution attempt failed but the SAME logical operation
 * may be retried with the SAME idempotency key. FAILED is terminal.
 */
export type WorkflowStatus =
  | "REQUEST_ACCEPTED"
  | "INCIDENT_CREATED"
  | "CHANNEL_PROVISIONING"
  | "INVESTIGATION_CREATED"
  | "COMPLETED"
  | "RETRYABLE"
  | "FAILED";

/** Last durable stage that completed (or is currently executing). */
export type ProvisioningStage = "DECLARE" | "CHANNEL" | "INVESTIGATION" | "EXTERNAL_IDENTITIES" | "DONE";

/** Typed outcome returned to every caller. */
export type ProvisioningOutcome = "COMPLETED" | "IN_PROGRESS" | "RETRYABLE" | "CONFLICT" | "FAILED";

/**
 * Workflow state persisted for durability and recovery.
 *
 * `fingerprint` is the deterministic digest of the request payload. It is
 * compared on every retry so the same key cannot silently target a different
 * incident. `leaseToken` fences state writes: a worker whose lease expired
 * cannot overwrite the state written by the worker that took over.
 */
export interface ProvisioningWorkflowState {
  readonly id: string; // Workflow instance ID (deterministic for idempotent requests)
  readonly teamId: TeamId;
  readonly operation: string;
  readonly status: WorkflowStatus;
  readonly stage: ProvisioningStage;
  readonly params: PersistedProvisionIncidentParams;
  readonly fingerprint: string;
  readonly requiresChannel: boolean;
  readonly incidentId: string | undefined;
  readonly channelId: string | undefined;
  readonly channelName: string | undefined;
  readonly investigationId: string | undefined;
  readonly error: string | undefined;
  readonly failedStage: ProvisioningStage | undefined;
  readonly attempts: number;
  readonly leaseToken: number | undefined;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly version: number;
}

/** Result of the provisioning workflow. Callers must branch on `status`. */
export interface ProvisioningResult {
  status: ProvisioningOutcome;
  /** True only when status === "COMPLETED". Never true while provisioning. */
  success: boolean;
  incidentId?: string;
  channelId?: string;
  investigationId?: string;
  error?: string;
  /** True when the caller hit an existing logical operation (retry/replay). */
  idempotentHit: boolean;
  /** True when a retry with the SAME key may make progress. */
  retryable?: boolean;
  /** Hint for how long to wait before retrying (IN_PROGRESS/RETRYABLE). */
  retryAfterMs?: number;
  /** Stage that failed, when known. */
  failedStage?: ProvisioningStage;
}

/** Raised by repositories when a logical workflow record already exists. */
export class WorkflowAlreadyExistsError extends Error {
  readonly workflowId: string;

  constructor(workflowId: string) {
    super(`Provisioning workflow already exists: ${workflowId}`);
    this.name = "WorkflowAlreadyExistsError";
    this.workflowId = workflowId;
  }
}

/** Raised when a versioned/fenced state write is rejected. */
export class WorkflowVersionConflictError extends Error {
  readonly workflowId: string;

  constructor(workflowId: string, message: string) {
    super(message);
    this.name = "WorkflowVersionConflictError";
    this.workflowId = workflowId;
  }
}

/** A lease/token was lost to a newer worker. */
export class ProvisioningLeaseLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvisioningLeaseLostError";
  }
}

/** Genuinely terminal provisioning failure (do not retry). */
export class ProvisioningTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProvisioningTerminalError";
  }
}

/** A non-terminal failure; retry the same operation with the same key. */
export class ProvisioningRetryableError extends Error {
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = "ProvisioningRetryableError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Repository interface for persisting workflow state.
 * Can be backed by MongoDB, Redis, or in-memory for testing.
 */
export interface IProvisioningWorkflowRepository {
  /** Creates a new logical workflow record. Throws WorkflowAlreadyExistsError on duplicate. */
  create(state: ProvisioningWorkflowState): Promise<ProvisioningWorkflowState>;

  /**
   * Updates an existing workflow record. Uses optimistic concurrency via
   * `version`, and (when `expected.leaseToken` is supplied) fences the write
   * so only the current lease holder can commit.
   */
  update(
    state: ProvisioningWorkflowState,
    expected?: { leaseToken?: number },
  ): Promise<ProvisioningWorkflowState>;

  /** Finds a workflow by its ID. */
  findById(id: string): Promise<ProvisioningWorkflowState | null>;

  /** Finds a workflow by its logical idempotency identity. */
  findByIdempotencyKey(teamId: TeamId, key: IdempotencyKey): Promise<ProvisioningWorkflowState | null>;

  /**
   * Records the fencing token on the workflow document. Only moves forward,
   * so a slow worker cannot restore an older token.
   */
  bindLease(id: string, token: number): Promise<boolean>;

  /** Clears the fencing token if (and only if) it still belongs to `token`. */
  clearLease(id: string, token: number): Promise<void>;
}

/** Temporary execution lease. Releasable; never the logical identity. */
export interface ProvisioningLease {
  readonly token: number;
  readonly owner: string;
  readonly expiresAt: Date;
}

export interface IProvisioningLeaseStore {
  /** Atomically acquires the lease if free/expired. Returns null if held. */
  acquire(workflowId: string, owner: string, ttlMs: number): Promise<ProvisioningLease | null>;
  /** Extends a live lease only when the caller still owns its fencing token. */
  renew(workflowId: string, token: number, ttlMs: number): Promise<boolean>;
  /** Releases only if `token` is still the current lease. */
  release(workflowId: string, token: number): Promise<void>;
  /** Reads the current lease (may be expired). */
  get(workflowId: string): Promise<ProvisioningLease | null>;
}

/**
 * In-memory implementation for testing. Mirrors production semantics:
 * duplicate creates throw, version/lease fencing is enforced.
 */
export class MemoryProvisioningWorkflowRepository implements IProvisioningWorkflowRepository {
  private readonly items = new Map<string, ProvisioningWorkflowState>();
  private readonly idempotencyIndex = new Map<string, string>(); // teamId:key -> workflowId

  async create(state: ProvisioningWorkflowState): Promise<ProvisioningWorkflowState> {
    if (this.items.has(state.id)) throw new WorkflowAlreadyExistsError(state.id);
    if (state.params.idempotencyKey) {
      const indexKey = `${state.teamId}:${state.params.idempotencyKey}`;
      const existing = this.idempotencyIndex.get(indexKey);
      if (existing) throw new WorkflowAlreadyExistsError(existing);
      this.idempotencyIndex.set(indexKey, state.id);
    }
    this.items.set(state.id, { ...state });
    return state;
  }

  async update(
    state: ProvisioningWorkflowState,
    expected?: { leaseToken?: number },
  ): Promise<ProvisioningWorkflowState> {
    const existing = this.items.get(state.id);
    if (!existing) throw new WorkflowVersionConflictError(state.id, `Workflow not found: ${state.id}`);
    if (existing.version !== state.version - 1) {
      throw new WorkflowVersionConflictError(
        state.id,
        `Version conflict: expected ${existing.version + 1}, got ${state.version}`,
      );
    }
    if (expected?.leaseToken !== undefined && existing.leaseToken !== expected.leaseToken) {
      throw new WorkflowVersionConflictError(
        state.id,
        `Lease fencing conflict: token ${expected.leaseToken} is no longer current`,
      );
    }
    this.items.set(state.id, { ...state });
    return state;
  }

  async findById(id: string): Promise<ProvisioningWorkflowState | null> {
    const found = this.items.get(id);
    return found ? { ...found } : null;
  }

  async findByIdempotencyKey(teamId: TeamId, key: IdempotencyKey): Promise<ProvisioningWorkflowState | null> {
    const workflowId = this.idempotencyIndex.get(`${teamId}:${key}`);
    if (!workflowId) return null;
    const found = this.items.get(workflowId);
    return found ? { ...found } : null;
  }

  async bindLease(id: string, token: number): Promise<boolean> {
    const existing = this.items.get(id);
    if (!existing) return false;
    const current = existing.leaseToken;
    if (current !== undefined && current >= token) return current === token;
    this.items.set(id, { ...existing, leaseToken: token });
    return true;
  }

  async clearLease(id: string, token: number): Promise<void> {
    const existing = this.items.get(id);
    if (!existing || existing.leaseToken !== token) return;
    this.items.set(id, { ...existing, leaseToken: undefined });
  }
}

/** In-memory execution lease store for tests and local development. */
export class MemoryProvisioningLeaseStore implements IProvisioningLeaseStore {
  private readonly leases = new Map<string, { owner: string; token: number; expiresAt: number }>();

  async acquire(workflowId: string, owner: string, ttlMs: number): Promise<ProvisioningLease | null> {
    const now = Date.now();
    const current = this.leases.get(workflowId);
    if (current && current.expiresAt > now) return null;
    const token = (current?.token ?? 0) + 1;
    const expiresAt = now + ttlMs;
    this.leases.set(workflowId, { owner, token, expiresAt });
    return { token, owner, expiresAt: new Date(expiresAt) };
  }

  async renew(workflowId: string, token: number, ttlMs: number): Promise<boolean> {
    const current = this.leases.get(workflowId);
    const now = Date.now();
    if (!current || current.token !== token || current.expiresAt <= now) return false;
    const expiresAt = now + ttlMs;
    this.leases.set(workflowId, { ...current, expiresAt });
    return true;
  }

  async release(workflowId: string, token: number): Promise<void> {
    const current = this.leases.get(workflowId);
    if (!current || current.token !== token) return;
    this.leases.set(workflowId, { ...current, expiresAt: 0 });
  }

  async get(workflowId: string): Promise<ProvisioningLease | null> {
    const current = this.leases.get(workflowId);
    if (!current) return null;
    return { token: current.token, owner: current.owner, expiresAt: new Date(current.expiresAt) };
  }

  /** Test helper: force-expire the current lease so a new worker can take over. */
  expire(workflowId: string): void {
    const current = this.leases.get(workflowId);
    if (current) this.leases.set(workflowId, { ...current, expiresAt: 0 });
  }
}

export interface ProvisioningWorkflowOptions {
  /** Execution lease TTL. Default: 5 minutes. */
  leaseTtlMs?: number;
  /** Stable worker identity used in lease ownership. */
  leaseOwner?: string;
}

/**
 * Incident Provisioning Workflow Orchestrator.
 *
 * Coordinates the Incident and Investigation domains WITHOUT bypassing their services.
 * Every mutation goes through IncidentCoordinator and InvestigationService.
 */
export type CoordinatorCtx = { teamId: TeamId; actor: SlackUserId; correlationId: string };

export class IncidentProvisioningWorkflow {
  private readonly leaseTtlMs: number;
  private readonly leaseOwner: string;

  constructor(
    private readonly incidentCoordinator: {
      declare(params: DeclareIncidentParams & { correlationId: string }): Promise<IncidentLike>;
      attachChannel(
        ctx: CoordinatorCtx,
        incidentId: IncidentId,
        channelId: SlackChannelId,
        channelName: string,
        permalink: string | null,
      ): Promise<IncidentLike>;
      findByChannel(teamId: TeamId, channelId: SlackChannelId): Promise<IncidentLike | null>;
      get?: (id: IncidentId, teamId: TeamId) => Promise<IncidentLike | null>;
      addMessageRef?: (
        ctx: CoordinatorCtx,
        incidentId: IncidentId,
        ref: {
          channelId: SlackChannelId;
          messageTs: MessageTs;
          threadTs: MessageTs | null;
          author: SlackUserId;
          text: string;
          permalink: string | null;
        },
      ) => Promise<IncidentLike>;
      setPrimaryInvestigationIdFromProvisioning(
        ctx: CoordinatorCtx,
        incidentId: IncidentId,
        investigationId: string,
      ): Promise<IncidentLike>;
      linkExternalIdentity?: (
        ctx: CoordinatorCtx,
        incidentId: IncidentId,
        provider: string,
        providerAccountId: string,
        externalIncidentId: string,
        metadata?: Record<string, unknown>,
      ) => Promise<IncidentLike>;
    },
    private readonly investigationService: InvestigationService,
    private readonly workflowRepo: IProvisioningWorkflowRepository,
    private readonly leaseStore: IProvisioningLeaseStore,
    private readonly membershipResolver: IMembershipResolver,
    options: ProvisioningWorkflowOptions = {},
  ) {
    this.leaseTtlMs = options.leaseTtlMs ?? 5 * 60 * 1000;
    this.leaseOwner = options.leaseOwner ?? `${process.pid}:${randomUUID()}`;
  }

  /**
   * Main entry point: provisions an incident end-to-end.
   *
   * First request: validate → authorize → fingerprint → atomically create the
   * logical record → acquire lease → execute stages → COMPLETED.
   *
   * Retry with the same key: find the SAME logical record → verify fingerprint
   * → acquire/recover lease → skip completed stages → resume → COMPLETED.
   */
  async provision(params: ProvisionIncidentParams): Promise<ProvisioningResult> {
    const correlationId = params.correlationId;
    const teamId = params.teamId;

    // ---- Validation (terminal, no record created) ----
    if (!params.title || !params.title.trim()) {
      return failedResult("Incident title is required", false);
    }
    if (!params.reporterId) {
      return failedResult("reporterId is required", false);
    }
    const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey.trim() : "";
    if (!idempotencyKey) {
      return failedResult("idempotencyKey is required for safe incident provisioning", false);
    }
    if (idempotencyKey.length > 200) {
      return failedResult("idempotencyKey must be 200 characters or fewer", false);
    }
    params = { ...params, idempotencyKey: idempotencyKey as IdempotencyKey };

    // ---- Authorization happens before any durable claim ----
    const level = await this.membershipResolver.resolveLevel(teamId, params.actor);
    if (!levelAtLeast(level, MembershipLevel.Member)) {
      throw new IncidentAuthorizationError("declare", level);
    }

    const fingerprint = computeProvisioningFingerprint(params);
    const key = params.idempotencyKey;

    logger.info("ProvisioningWorkflow", "Start", {
      correlationId,
      teamId,
      title: params.title,
      idempotencyKey: key ?? "none",
    });

    // ---- Find or atomically create the permanent logical record ----
    let state = key ? await this.workflowRepo.findByIdempotencyKey(teamId, key) : null;
    let idempotentHit = state !== null;

    if (!state) {
      try {
        const created = await this.createLogicalRecord(params, fingerprint);
        state = created.state;
        // `createLogicalRecord` returns the existing winner when another
        // caller won the unique-identity race.
        idempotentHit = !created.created;
      } catch (error) {
        logger.error("ProvisioningWorkflow", "LogicalRecordCreateFailed", {
          correlationId,
          teamId,
          error: error instanceof Error ? error.message : String(error),
        });
        return retryableResult("Could not create the provisioning record; retry with the same key", false);
      }
    }
    if (!state) {
      return retryableResult("Could not create or load provisioning workflow", false);
    }

    // ---- Same key + different payload is a typed conflict ----
    if (state.fingerprint && state.fingerprint !== fingerprint) {
      logger.warn("ProvisioningWorkflow", "Conflict", {
        correlationId,
        workflowId: state.id,
        idempotentHit: true,
      });
      return conflictResult(state);
    }

    // ---- Completed replay: return the original result, never re-provision ----
    if (state.status === "COMPLETED") {
      logger.info("ProvisioningWorkflow", "CompletedReplay", {
        correlationId,
        workflowId: state.id,
        incidentId: state.incidentId ?? "none",
      });
      return completedResult(state, true);
    }

    // ---- Terminal failure: same key must not silently re-run ----
    if (state.status === "FAILED") {
      logger.warn("ProvisioningWorkflow", "TerminalReplay", {
        correlationId,
        workflowId: state.id,
        error: state.error ?? "terminal failure",
      });
      const terminalResult = resultFromState(state, "FAILED", true, state.error ?? "provisioning failed terminally");
      terminalResult.retryable = false;
      return terminalResult;
    }

    // ---- Acquire the temporary execution lease ----
    const lease = await this.leaseStore.acquire(state.id, this.leaseOwner, this.leaseTtlMs);
    if (!lease) {
      // Another worker owns execution. Return the freshest durable status,
      // never the snapshot we happened to read before the lease attempt.
      const latest = (await this.workflowRepo.findById(state.id)) ?? state;
      logger.info("ProvisioningWorkflow", "InProgress", {
        correlationId,
        workflowId: latest.id,
        status: latest.status,
      });
      return inProgressResult(latest);
    }

    const bound = await this.workflowRepo.bindLease(state.id, lease.token);
    if (!bound) {
      await this.releaseLease(state.id, lease.token);
      return inProgressResult(state);
    }

    let current = await this.workflowRepo.findById(state.id);
    if (!current) {
      await this.releaseLease(state.id, lease.token);
      return retryableResult("Provisioning workflow disappeared during execution", true);
    }

    if (current.fingerprint && current.fingerprint !== fingerprint) {
      await this.releaseLease(state.id, lease.token);
      return conflictResult(current);
    }
    if (current.status === "COMPLETED") {
      await this.releaseLease(state.id, lease.token);
      return completedResult(current, true);
    }

    // The workflow's original request snapshot is authoritative. Runtime-only
    // values (the current Slack client, actor authorization context, and trace
    // correlation ID) are supplied by this attempt. In particular, config
    // values such as defaultCommanderId and the original Trigger must not
    // silently change between retries.
    let leaseLost = false;
    let renewalInFlight: Promise<void> | undefined;
    const heartbeatIntervalMs = Math.max(25, Math.floor(this.leaseTtlMs / 3));
    const leaseHeartbeat = setInterval(() => {
      if (leaseLost || renewalInFlight) return;
      renewalInFlight = this.leaseStore
        .renew(state.id, lease.token, this.leaseTtlMs)
        .then((renewed) => {
          if (!renewed) leaseLost = true;
        })
        .catch(() => {
          // Failing closed is safer than allowing a potentially stale worker
          // to continue creating external resources after losing its lease.
          leaseLost = true;
        })
        .finally(() => {
          renewalInFlight = undefined;
        });
    }, heartbeatIntervalMs);
    leaseHeartbeat.unref?.();
    const assertLease = async (): Promise<void> => {
      // Wait for any heartbeat already in flight, then verify the persisted
      // fencing token and expiry immediately before another durable or
      // external side effect. Checking only the local heartbeat flag leaves a
      // race when MongoDB is slow and the lease has expired but renewal has
      // not returned yet.
      if (renewalInFlight) await renewalInFlight;
      const currentLease = await this.leaseStore.get(state.id);
      if (
        leaseLost ||
        !currentLease ||
        currentLease.token !== lease.token ||
        currentLease.expiresAt.getTime() <= Date.now()
      ) {
        leaseLost = true;
        throw new ProvisioningRetryableError(
          "Provisioning execution lease was lost; retry with the same idempotency key",
        );
      }
    };

    try {
      const executionParams = restoreExecutionParams(current.params, params);

      await assertLease();
      // Mark the attempt and clear any previous failure marker.
      current = await this.updateWorkflow(current, lease.token, {
        status: current.incidentId ? "INCIDENT_CREATED" : "REQUEST_ACCEPTED",
        error: undefined,
        failedStage: undefined,
        attempts: current.attempts + 1,
        ...(current.fingerprint ? {} : { fingerprint }),
      });

      // ---- Stage 1: Declare incident ----
      if (!current.incidentId) {
        await assertLease();
        const incident = await this.incidentCoordinator.declare({
          ...this.buildDeclareParams(executionParams),
          correlationId,
        });
        await assertLease();
        current = await this.updateWorkflow(current, lease.token, {
          status: "INCIDENT_CREATED",
          stage: "CHANNEL",
          incidentId: incident.id,
        });
        logger.info("ProvisioningWorkflow", "IncidentDeclared", {
          correlationId,
          workflowId: current.id,
          incidentId: incident.id,
        });
      }

      // ---- Stage 2: Provision/reconcile Slack channel ----
      if (current.requiresChannel) {
        await assertLease();
        current = await this.provisionChannel(current, executionParams, lease.token, assertLease);
      }

      // ---- Stage 3: Create/reconcile primary investigation ----
      if (!current.investigationId) {
        await assertLease();
        const incidentId = current.incidentId;
        if (!incidentId) {
          throw new ProvisioningRetryableError("Cannot create investigation before the incident exists");
        }

        const trigger = executionParams.trigger ?? this.createSyntheticTrigger(executionParams);
        const acquisition = await this.investigationService.createOrFindPrimaryInvestigation({
          title: executionParams.title,
          description: executionParams.description ?? "",
          severity: executionParams.severity ?? IncidentSeverity.Minor,
          trigger,
          createdBy: executionParams.reporterId as UserId,
          ...(executionParams.organizationId ? { organizationId: executionParams.organizationId } : {}),
          // The explicit top-level link participates in the unique primary
          // index; metadata.teamId is part of that compound identity.
          teamId,
          incidentId,
          metadata: {
            teamId,
            channelId: current.channelId ?? "",
            threadTs: "",
            rootMessageTs: "",
            incidentId,
          },
        });
        const investigation = acquisition.investigation;

        await assertLease();
        current = await this.updateWorkflow(current, lease.token, {
          status: "INVESTIGATION_CREATED",
          stage: "INVESTIGATION",
          investigationId: investigation.id,
        });
        logger.info("ProvisioningWorkflow", "InvestigationReady", {
          correlationId,
          workflowId: current.id,
          investigationId: investigation.id,
        });
      }

      // Bidirectional link (idempotent: only writes when different). This is
      // a required invariant for a completed primary-investigation workflow.
      if (current.investigationId && current.incidentId) {
        await assertLease();
        const incident = this.incidentCoordinator.get
          ? await this.incidentCoordinator.get(current.incidentId, teamId)
          : null;
        if (!incident || incident.investigationId !== current.investigationId) {
          await this.incidentCoordinator.setPrimaryInvestigationIdFromProvisioning(
            { teamId, actor: executionParams.reporterId, correlationId },
            current.incidentId,
            current.investigationId,
          );
        }
      }

      // ---- Stage 4: external identity links are required before completion ----
      // Each link is idempotent, so a retry safely replays earlier successful
      // links and continues after the one that failed.
      if (normalizeExternalIdentities(executionParams.externalIdentities).length > 0) {
        await assertLease();
        current = await this.updateWorkflow(current, lease.token, {
          stage: "EXTERNAL_IDENTITIES",
        });
        await this.linkExternalIdentities(current.incidentId, executionParams, correlationId, assertLease);
      }

      // ---- Complete ----
      await assertLease();
      current = await this.updateWorkflow(current, lease.token, {
        status: "COMPLETED",
        stage: "DONE",
        error: undefined,
        failedStage: undefined,
      });

      logger.info("ProvisioningWorkflow", "Completed", {
        correlationId,
        workflowId: current.id,
        incidentId: current.incidentId ?? "none",
        channelId: current.channelId ?? "none",
        investigationId: current.investigationId ?? "none",
        attempts: current.attempts,
      });

      return completedResult(current, idempotentHit);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      // Stage helpers update local state and may have persisted resources just
      // before throwing. Always persist the failure on top of the LATEST
      // durable state, never the snapshot captured before the stage ran.
      try {
        const latest = await this.workflowRepo.findById(current.id);
        if (latest) current = latest;
      } catch (reloadError) {
        logger.warn("ProvisioningWorkflow", "FailureStateReloadFailed", {
          correlationId,
          workflowId: current.id,
          error: reloadError instanceof Error ? reloadError.message : String(reloadError),
        });
      }

      const terminal =
        error instanceof ProvisioningTerminalError ||
        error instanceof IncidentChannelConflictError ||
        /already has a different channel/i.test(message);
      const status: WorkflowStatus = terminal ? "FAILED" : "RETRYABLE";
      const failedStage = current.stage;

      logger[terminal ? "error" : "warn"]("ProvisioningWorkflow", terminal ? "TerminalFailure" : "RetryableFailure", {
        correlationId,
        workflowId: current.id,
        incidentId: current.incidentId ?? "none",
        stage: failedStage,
        attempts: current.attempts,
        error: message,
      });

      // Persist the failure state durably. If this write fails (e.g. lease
      // was lost), log it and still return a typed result: the logical record
      // remains RETRYABLE for the next worker.
      try {
        await assertLease();
        current = await this.updateWorkflow(current, lease.token, {
          status,
          error: message,
          failedStage,
        });
      } catch (persistError) {
        logger.error("ProvisioningWorkflow", "FailureStatePersistFailed", {
          correlationId,
          workflowId: current.id,
          stage: failedStage,
          error: persistError instanceof Error ? persistError.message : String(persistError),
        });
      }

      const result = resultFromState(current, status, idempotentHit, message);
      result.retryable = !terminal;
      if (!terminal) result.retryAfterMs = 1000;
      return result;
    } finally {
      clearInterval(leaseHeartbeat);
      if (renewalInFlight) await renewalInFlight;
      await this.releaseLease(state.id, lease.token);
    }
  }

  /**
   * Creates the permanent logical record. Returns the existing record when a
   * concurrent request wins the unique identity race.
   */
  private async createLogicalRecord(
    params: ProvisionIncidentParams,
    fingerprint: string,
  ): Promise<{ state: ProvisioningWorkflowState; created: boolean }> {
    const key = params.idempotencyKey;
    const workflowId = key
      ? buildWorkflowId(params.teamId, PROVISIONING_OPERATION, key)
      : randomUUID();
    const now = new Date();

    const initial: ProvisioningWorkflowState = {
      id: workflowId,
      teamId: params.teamId,
      operation: PROVISIONING_OPERATION,
      status: "REQUEST_ACCEPTED",
      stage: "DECLARE",
      params: sanitizeParams(params),
      fingerprint,
      requiresChannel: Boolean(params.slackClient),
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
      version: 1,
    };

    try {
      const state = await this.workflowRepo.create(initial);
      return { state, created: true };
    } catch (error) {
      if (!(error instanceof WorkflowAlreadyExistsError)) throw error;
      // Another worker created the logical record first. Load and resume it.
      const existing = key
        ? await this.workflowRepo.findByIdempotencyKey(params.teamId, key)
        : await this.workflowRepo.findById(workflowId);
      if (!existing) throw error;
      return { state: existing, created: false };
    }
  }

  /** Stage 2: create or reconcile the Slack channel, then attach it. */
  private async provisionChannel(
    state: ProvisioningWorkflowState,
    params: ProvisionIncidentParams,
    leaseToken: number,
    assertLease: () => Promise<void>,
  ): Promise<ProvisioningWorkflowState> {
    if (!state.incidentId) {
      throw new ProvisioningRetryableError("Cannot provision a channel before the incident exists");
    }
    const client = params.slackClient;
    if (!client) {
      throw new ProvisioningRetryableError(
        "Slack client is required to resume channel provisioning; retry from the original source",
      );
    }

    let current = state;
    const incidentId = current.incidentId as IncidentId;
    await assertLease();

    // Persist the intended name before calling Slack. A stable ownership
    // marker is also written to the channel topic so a retry never adopts an
    // unrelated channel merely because its name happens to match.
    let channelName = current.channelName;
    if (!channelName) {
      channelName = buildChannelName(params.title, current.createdAt, channelSuffix(current.id));
      current = await this.updateWorkflow(current, leaseToken, {
        status: "CHANNEL_PROVISIONING",
        stage: "CHANNEL",
        channelName,
      });
    }
    const ownershipMarker = buildChannelOwnershipMarker(incidentId, current.id);

    // Reconcile from the incident first: attach may have succeeded while the
    // workflow state write was lost.
    const existingIncident = this.incidentCoordinator.get
      ? await this.incidentCoordinator.get(incidentId, params.teamId)
      : null;

    let channelId = current.channelId;
    let channelIdSource: "workflow" | "incident" | "slack" | "created" | undefined =
      channelId ? "workflow" : undefined;
    if (!channelId && existingIncident?.channelId) {
      channelId = existingIncident.channelId;
      channelName = existingIncident.channelName ?? channelName;
      channelIdSource = "incident";
    }

    // Prefer the ownership topic. If a hard crash happened between the Slack
    // create call and topic tagging, findChannelByName can also reconcile the
    // exact deterministic workflow-nonce name and tag it now.
    if (!channelId) {
      const found = await findChannelByName(client, channelName, ownershipMarker);
      if (found) {
        channelId = found.channelId;
        channelName = found.channelName;
        channelIdSource = "slack";
      }
    }

    if (!channelId) {
      await assertLease();
      let created: { id?: string; name?: string } | undefined;
      try {
        const result = await client.conversations.create({ name: channelName, is_private: true });
        created = result.channel;
      } catch (error) {
        if (!isNameTakenError(error)) throw error;
        // The deterministic name already exists. Never create a second
        // channel with a random suffix; reconcile it or ask for intervention.
        const found = await findChannelByName(client, channelName, ownershipMarker);
        if (!found) {
          throw new ProvisioningRetryableError(
            `Slack channel ${channelName} already exists but its ownership could not be verified; manual reconciliation required`,
          );
        }
        channelId = found.channelId;
        channelName = found.channelName;
        channelIdSource = "slack";
      }

      if (!channelId && created?.id) {
        channelId = created.id;
        channelName = created.name ?? channelName;
        channelIdSource = "created";
      }
      if (!channelId) {
        throw new ProvisioningRetryableError("Failed to create Slack channel: no channel ID returned");
      }

    }

    // Newly created channels are tagged before their ID checkpoint is written,
    // closing the create→persist crash window. If tagging fails, persist the
    // known ID before returning so the next attempt can repair the topic.
    if (channelIdSource === "created" || channelIdSource === "incident" || channelIdSource === "workflow" || channelIdSource === "slack") {
      await assertLease();
      try {
        await ensureChannelOwnership(client, channelId, ownershipMarker);
      } catch (error) {
        if (channelIdSource === "created" && !current.channelId) {
          current = await this.updateWorkflow(current, leaseToken, {
            channelId,
            channelName,
            status: "CHANNEL_PROVISIONING",
            stage: "CHANNEL",
          });
        }
        throw error;
      }
    }

    if (current.channelId !== channelId || current.channelName !== channelName) {
      await assertLease();
      current = await this.updateWorkflow(current, leaseToken, {
        channelId,
        channelName,
        status: "CHANNEL_PROVISIONING",
        stage: "CHANNEL",
      });
    }

    // Attach to the incident if not already attached.
    const latestIncident = this.incidentCoordinator.get
      ? await this.incidentCoordinator.get(incidentId, params.teamId)
      : existingIncident;
    if (!latestIncident || latestIncident.channelId !== channelId) {
      await assertLease();
      const permalink = await this.getPermalinkSafe(client, channelId);
      await assertLease();
      await this.incidentCoordinator.attachChannel(
        { teamId: params.teamId, actor: params.reporterId, correlationId: params.correlationId },
        incidentId,
        channelId as SlackChannelId,
        channelName,
        permalink,
      );
    }

    // Invites are best-effort and isolated so a retry never fails on them.
    const usersToInvite = [params.reporterId];
    if (params.defaultCommanderId && params.defaultCommanderId !== params.reporterId) {
      usersToInvite.push(params.defaultCommanderId);
    }
    for (const userId of usersToInvite) {
      await assertLease();
      try {
        await client.conversations.invite({ channel: channelId, users: userId });
      } catch (error) {
        logger.warn("ProvisioningWorkflow", "InviteFailed", {
          correlationId: params.correlationId,
          userId,
          channelId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await assertLease();
    return this.updateWorkflow(current, leaseToken, {
      status: "CHANNEL_PROVISIONING",
      stage: "INVESTIGATION",
    });
  }

  /** External identity links are required, durable provisioning stages. */
  private async linkExternalIdentities(
    incidentId: string | undefined,
    params: ProvisionIncidentParams,
    correlationId: string,
    assertLease: () => Promise<void>,
  ): Promise<void> {
    const identities = normalizeExternalIdentities(params.externalIdentities);
    if (identities.length === 0) return;
    if (!incidentId) {
      throw new ProvisioningRetryableError("Cannot link external identities before the incident exists");
    }
    if (!this.incidentCoordinator.linkExternalIdentity) {
      throw new ProvisioningTerminalError(
        "External identities were supplied, but external identity linking is not configured",
      );
    }

    for (const identity of identities) {
      await assertLease();
      try {
        await this.incidentCoordinator.linkExternalIdentity(
          { teamId: params.teamId, actor: params.reporterId, correlationId },
          incidentId,
          identity.provider,
          identity.providerAccountId,
          identity.externalIncidentId,
          { source: "provisioning", correlationId },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("ProvisioningWorkflow", "ExternalIdentityLinkFailed", {
          correlationId,
          incidentId,
          provider: identity.provider,
          providerAccountId: identity.providerAccountId,
          externalIncidentId: identity.externalIncidentId,
          error: message,
        });
        // An identity already owned by another internal Incident cannot be
        // repaired by retrying this provisioning operation. Other failures
        // bubble up and leave the workflow RETRYABLE.
        if (/already linked to incident/i.test(message)) {
          throw new ProvisioningTerminalError(message);
        }
        throw error;
      }
    }
  }

  /**
   * Updates workflow state with optimistic concurrency AND lease fencing.
   * Always call with the freshest state returned by the previous update.
   */
  private async updateWorkflow(
    state: ProvisioningWorkflowState,
    leaseToken: number,
    updates: Partial<
      Omit<
        ProvisioningWorkflowState,
        "id" | "teamId" | "operation" | "params" | "createdAt" | "version" | "updatedAt"
      >
    >,
  ): Promise<ProvisioningWorkflowState> {
    const next: ProvisioningWorkflowState = {
      ...state,
      ...updates,
      version: state.version + 1,
      updatedAt: new Date(),
    };

    try {
      return await this.workflowRepo.update(next, { leaseToken });
    } catch (error) {
      if (error instanceof WorkflowVersionConflictError) {
        throw new ProvisioningLeaseLostError(error.message);
      }
      throw error;
    }
  }

  private async releaseLease(workflowId: string, token: number): Promise<void> {
    try {
      await this.leaseStore.release(workflowId, token);
    } catch (error) {
      logger.error("ProvisioningWorkflow", "LeaseReleaseFailed", {
        workflowId,
        token,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await this.workflowRepo.clearLease(workflowId, token);
    } catch (error) {
      logger.error("ProvisioningWorkflow", "LeaseFenceClearFailed", {
        workflowId,
        token,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async getPermalinkSafe(client: ChannelClientLike, channelId: string): Promise<string | null> {
    try {
      const result = await client.chat.getPermalink({ channel: channelId, message_ts: "0" });
      return result.permalink ?? null;
    } catch {
      return null;
    }
  }

  private buildDeclareParams(params: ProvisionIncidentParams): DeclareIncidentParams {
    return {
      teamId: params.teamId,
      title: params.title,
      reporterId: params.reporterId,
      originChannelId: params.originChannelId ?? null,
      originMessageTs: params.originMessageTs ?? null,
      ...(params.organizationId ? { organizationId: params.organizationId } : {}),
      ...(params.description ? { description: params.description } : {}),
      ...(params.incidentType ? { incidentType: params.incidentType } : {}),
      ...(params.affectedService ? { affectedService: params.affectedService } : {}),
      ...(params.severity ? { severity: params.severity } : {}),
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      ...(params.defaultCommanderId ? { defaultCommanderId: params.defaultCommanderId } : {}),
    };
  }

  /**
   * Creates a synthetic trigger when none is provided (e.g., REST API).
   */
  private createSyntheticTrigger(params: ProvisionIncidentParams): Trigger {
    return {
      id: randomUUID() as unknown as Trigger["id"],
      source: TriggerSource.API,
      type: TriggerType.ManualAPI,
      actor: params.reporterId,
      payload: {
        title: params.title,
        description: params.description,
        incidentType: params.incidentType,
        affectedService: params.affectedService,
        severity: params.severity,
        originChannelId: params.originChannelId,
        originMessageTs: params.originMessageTs,
        externalIdentities: normalizeExternalIdentities(params.externalIdentities),
      },
      timestamp: new Date(),
      metadata: {
        teamId: params.teamId,
        organizationId: params.organizationId,
        correlationId: params.correlationId,
        provisionedBy: "workflow",
      },
    } as Trigger;
  }
}

/**
 * Deterministic digest of the operation payload.
 *
 * Excludes transport/execution details (correlationId, slackClient, trigger)
 * and canonicalizes text and map ordering so retries with an equivalent
 * payload produce the same fingerprint regardless of JSON key order.
 */
export function computeProvisioningFingerprint(params: ProvisionIncidentParams): string {
  const identities = normalizeExternalIdentities(params.externalIdentities).sort((a, b) =>
    `${a.provider}\u0000${a.providerAccountId}\u0000${a.externalIncidentId}`.localeCompare(
      `${b.provider}\u0000${b.providerAccountId}\u0000${b.externalIncidentId}`,
    ),
  );

  const canonical = {
    operation: PROVISIONING_OPERATION,
    teamId: params.teamId,
    organizationId: params.organizationId ?? null,
    title: normalizeText(params.title),
    description: normalizeText(params.description ?? ""),
    incidentType: normalizeText(params.incidentType ?? ""),
    affectedService: normalizeText(params.affectedService ?? ""),
    severity: params.severity ?? null,
    reporterId: params.reporterId,
    originChannelId: params.originChannelId ?? null,
    originMessageTs: params.originMessageTs ?? null,
    // Derived/config-resolved fields (defaultCommanderId) are intentionally
    // excluded: they may change between attempts without changing the
    // operation's payload, and the original attempt's value must win.
    externalIdentities: identities,
  };

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function buildWorkflowId(teamId: string, operation: string, key: string): string {
  return `wf_${createHash("sha256").update(`${teamId}\u0000${operation}\u0000${key}`).digest("hex").slice(0, 32)}`;
}

function channelSuffix(workflowId: string): string {
  // Slack channel creation and topic tagging are two separate API calls. A
  // process can die between them, before we have a channel ID or ownership
  // topic to persist. Embed a 64-bit workflow nonce in the deterministic
  // channel name so only the same logical workflow can safely reconcile that
  // narrow create→tag window on retry.
  const suffix = workflowId.replace(/^wf_/, "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 16);
  return suffix.padEnd(16, "0");
}

function buildChannelOwnershipMarker(incidentId: string, workflowId: string): string {
  return `[runbookai:incident=${incidentId};workflow=${workflowId}]`;
}

/**
 * Convert supported caller formats into a stable, serializable identity list.
 * The legacy Map form has no account field, so it is scoped to the explicit
 * compatibility account "default". New integrations should use the array
 * form and provide their real providerAccountId.
 */
export function normalizeExternalIdentities(
  input?: ProvisioningExternalIdentities | Record<string, string>,
): ProvisioningExternalIdentity[] {
  if (!input) return [];

  const identities: ProvisioningExternalIdentity[] = Array.isArray(input)
    ? input.map((identity) => ({
        provider: identity.provider.trim().toLowerCase(),
        providerAccountId: identity.providerAccountId.trim(),
        externalIncidentId: identity.externalIncidentId.trim(),
      }))
    : typeof (input as ReadonlyMap<string, string>).entries === "function"
      ? [...(input as ReadonlyMap<string, string>).entries()].map(([provider, externalIncidentId]) => ({
          provider: provider.trim().toLowerCase(),
          providerAccountId: "default",
          externalIncidentId: externalIncidentId.trim(),
        }))
      : Object.entries(input as Record<string, string>).map(([provider, externalIncidentId]) => ({
          provider: provider.trim().toLowerCase(),
          providerAccountId: "default",
          externalIncidentId: String(externalIncidentId).trim(),
        }));

  const seen = new Set<string>();
  for (const identity of identities) {
    if (!identity.provider || !identity.providerAccountId || !identity.externalIncidentId) {
      throw new Error("External identities require provider, providerAccountId, and externalIncidentId");
    }
    const key = `${identity.provider}\u0000${identity.providerAccountId}\u0000${identity.externalIncidentId}`;
    if (seen.has(key)) throw new Error(`Duplicate external identity: ${identity.provider}:${identity.externalIncidentId}`);
    seen.add(key);
  }

  return identities;
}

/** Persist request-defining data and its original trigger; Slack clients remain runtime-only. */
function sanitizeParams(params: ProvisionIncidentParams): PersistedProvisionIncidentParams {
  const { slackClient: _slackClient, externalIdentities, ...rest } = params;
  return {
    ...rest,
    ...(externalIdentities
      ? { externalIdentities: normalizeExternalIdentities(externalIdentities) }
      : {}),
  };
}

/**
 * Rehydrate the original request snapshot with only attempt-scoped runtime
 * dependencies. This prevents a retry after a config change from silently
 * changing the commander or replacing the original integration Trigger.
 * Also supports legacy persisted object-shaped externalIdentities.
 */
function restoreExecutionParams(
  stored: PersistedProvisionIncidentParams,
  runtime: ProvisionIncidentParams,
): ProvisionIncidentParams {
  const rawIdentities = stored.externalIdentities as
    | ProvisioningExternalIdentities
    | Record<string, string>
    | undefined;
  const identities = normalizeExternalIdentities(rawIdentities);
  const trigger = stored.trigger ?? runtime.trigger;

  // Explicitly preserve the original commander and trigger from the durable request snapshot.
  // Runtime-only values (actor, correlationId, slackClient) are supplied by the current attempt.
  const commander = stored.defaultCommanderId ?? runtime.defaultCommanderId;

  return {
    ...stored,
    actor: runtime.actor,
    correlationId: runtime.correlationId,
    ...(commander !== undefined ? { defaultCommanderId: commander } : {}),
    ...(identities.length > 0 ? { externalIdentities: identities } : {}),
    ...(trigger ? { trigger } : {}),
    ...(runtime.slackClient ? { slackClient: runtime.slackClient } : {}),
  };
}

async function findChannelByName(
  client: ChannelClientLike,
  name: string,
  ownershipMarker: string,
): Promise<{ channelId: string; channelName: string } | null> {
  const list = client.conversations.list;
  if (!list) return null;

  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    let response: {
      channels?: Array<{ id?: string; name?: string }>;
      response_metadata?: { next_cursor?: string };
    };
    try {
      response = await list({
        limit: 1000,
        types: "private_channel,public_channel",
        exclude_archived: true,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      // Reconciliation is best-effort; callers fall back to create.
      return null;
    }

    const match = response.channels?.find((channel) => channel.name === name && channel.id);
    if (match?.id) {
      try {
        const details = await client.conversations.info({ channel: match.id });
        const topic = details.channel?.topic?.value ?? "";
        if (topic.includes(ownershipMarker)) {
          return { channelId: match.id, channelName: details.channel?.name ?? match.name ?? name };
        }

        // A hard crash can happen after conversations.create succeeds but
        // before conversations.setTopic writes the ownership marker. In that
        // one window, adopt only a channel with the exact persisted name and
        // this workflow's 64-bit nonce. A generic name match is never enough.
        const workflowId = ownershipMarker.match(/;workflow=(wf_[a-f0-9]+)\]/i)?.[1];
        const expectedNonce = workflowId ? channelSuffix(workflowId) : "";
        const hasOnlyThisWorkflowNonce = expectedNonce.length === 16 && name.endsWith(`-${expectedNonce}`);
        const foreignRunbookMarker = /\[runbookai:[^\]]+\]/i.test(topic);
        if (hasOnlyThisWorkflowNonce && !foreignRunbookMarker) {
          return { channelId: match.id, channelName: details.channel?.name ?? match.name ?? name };
        }
      } catch {
        // A name match without verifiable ownership is not safe to adopt.
        return null;
      }
    }

    cursor = response.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  return null;
}

/** Ensure a channel's Slack topic identifies the exact Incident/workflow. */
async function ensureChannelOwnership(
  client: ChannelClientLike,
  channelId: string,
  ownershipMarker: string,
): Promise<void> {
  let details: Awaited<ReturnType<ChannelClientLike["conversations"]["info"]>>;
  try {
    details = await client.conversations.info({ channel: channelId });
  } catch (error) {
    throw new ProvisioningRetryableError(
      `Could not verify Slack channel ${channelId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const topic = details.channel?.topic?.value ?? "";
  if (topic.includes(ownershipMarker)) return;

  const existingMarker = topic.match(/\[runbookai:incident=[^\]]+\]/)?.[0];
  if (existingMarker && existingMarker !== ownershipMarker) {
    throw new ProvisioningTerminalError(
      `Slack channel ${channelId} is already tagged as belonging to another RunbookAI incident`,
    );
  }

  if (!client.conversations.setTopic) {
    throw new ProvisioningRetryableError(
      "Slack client does not support channel topic updates required for safe ownership reconciliation",
    );
  }

  // Preserve the existing topic after the ownership marker. Slack topics are
  // limited to 250 characters, so keep the marker intact at the front.
  const nextTopic = `${ownershipMarker}${topic ? ` ${topic}` : ""}`.slice(0, 250);
  try {
    await client.conversations.setTopic({ channel: channelId, topic: nextTopic });
    const verified = await client.conversations.info({ channel: channelId });
    if (!(verified.channel?.topic?.value ?? "").includes(ownershipMarker)) {
      throw new Error("Slack did not persist the RunbookAI ownership marker");
    }
  } catch (error) {
    throw new ProvisioningRetryableError(
      `Could not mark Slack channel ${channelId} for incident ownership: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isNameTakenError(error: unknown): boolean {
  return error instanceof Error && /name_taken/i.test(error.message);
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const withCode = error as Error & { code?: number | string };
  return withCode.code === 11000 || /duplicate key|E11000/i.test(error.message);
}

function completedResult(state: ProvisioningWorkflowState, idempotentHit: boolean): ProvisioningResult {
  return resultFromState(state, "COMPLETED", idempotentHit);
}

function conflictResult(state: ProvisioningWorkflowState): ProvisioningResult {
  const result = resultFromState(state, "CONFLICT", true, "Idempotency key was already used with a different payload");
  result.retryable = false;
  return result;
}

function inProgressResult(state: ProvisioningWorkflowState): ProvisioningResult {
  const result = resultFromState(state, "IN_PROGRESS", true, "Provisioning is already in progress for this idempotency key");
  result.retryable = true;
  result.retryAfterMs = 1000;
  return result;
}

function retryableResult(error: string, idempotentHit: boolean): ProvisioningResult {
  return {
    status: "RETRYABLE",
    success: false,
    idempotentHit,
    error,
    retryable: true,
    retryAfterMs: 1000,
  };
}

function failedResult(error: string, idempotentHit: boolean): ProvisioningResult {
  return { status: "FAILED", success: false, idempotentHit, error, retryable: false };
}

function resultFromState(
  state: ProvisioningWorkflowState,
  status: ProvisioningOutcome,
  idempotentHit: boolean,
  error?: string,
): ProvisioningResult {
  const result: ProvisioningResult = {
    status,
    success: status === "COMPLETED",
    idempotentHit,
  };
  if (state.incidentId !== undefined) result.incidentId = state.incidentId;
  if (state.channelId !== undefined) result.channelId = state.channelId;
  if (state.investigationId !== undefined) result.investigationId = state.investigationId;
  if (error !== undefined) result.error = error;
  else if (state.error !== undefined) result.error = state.error;
  if (state.failedStage !== undefined) result.failedStage = state.failedStage;
  return result;
}

/**
 * Interface for idempotency store used by ProvisioningWorkflow.
 * Matches the IIdempotencyStore interface from IncidentRepository.
 *
 * @deprecated The workflow now uses a dedicated logical record plus an
 * execution lease. Kept exported for compatibility with older imports.
 */
export interface IIncidentIdempotencyStore {
  claim(teamId: string, key: string, ttlSeconds?: number): Promise<boolean>;
  release(teamId: string, key: string): Promise<void>;
}
