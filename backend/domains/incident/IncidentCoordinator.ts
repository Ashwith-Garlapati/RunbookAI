/**
 * Incident Domain - Incident Coordinator (sole mutator for incidents).
 *
 * Every Slack handler, modal, action, and REST controller MUST go through
 * here. Responsibilities:
 * - resolve membership → authorize (server-side, never trust Slack alone)
 * - enforce idempotency keys (no duplicate incidents/channels/actions)
 * - mutate the aggregate → persist → publish incident.* events
 *
 * No AI. No investigation logic. Deterministic coordination only.
 */

import type {
  IncidentId,
  TeamId,
  SlackUserId,
  SlackChannelId,
  MessageTs,
  ActionId,
  FollowUpId,
  IdempotencyKey,
} from "./types.js";
import { Incident, type DeclareIncidentParams, type ActionStatus, type FollowUpStatus } from "./Incident.js";
import { IncidentStatus } from "./IncidentStatus.js";
import { IncidentSeverity } from "./IncidentSeverity.js";
import { IncidentRole, MembershipLevel, levelAtLeast } from "./IncidentRoles.js";
import type {
  IIncidentRepository,
  IIdempotencyStore,
  IMembershipResolver,
} from "./IncidentRepository.js";
import { IncidentVersionConflictError, IncidentChannelConflictError } from "./IncidentRepository.js";
import { IncidentBus } from "./IncidentBus.js";
import {
  canPerform,
  canAssignRole,
  IncidentAuthorizationError,
  type IncidentOperation,
} from "./IncidentPermissions.js";
import { logger } from "../../observability/logger.js";

export interface CoordinatorContext {
  readonly teamId: TeamId;
  readonly actor: SlackUserId;
  readonly correlationId: string;
  readonly idempotencyKey?: IdempotencyKey;
}

export class IncidentCoordinator {
  constructor(
    private readonly _repo: IIncidentRepository,
    private readonly _bus: IncidentBus,
    private readonly _idempotency: IIdempotencyStore,
    private readonly _membership: IMembershipResolver,
  ) {}

  get bus(): IncidentBus {
    return this._bus;
  }

  // ---------- declaration ----------

  async declare(params: DeclareIncidentParams & { correlationId: string }): Promise<Incident> {
    const ctx: CoordinatorContext = {
      teamId: params.teamId,
      actor: params.reporterId,
      correlationId: params.correlationId,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    };
    await this.authorize(ctx, "declare");
    if (params.idempotencyKey) {
      const existing = await this._repo.findByIdempotencyKey(params.teamId, params.idempotencyKey);
      if (existing) {
        logger.info("Coordinator", "DeclareIdempotentHit", {
          correlationId: ctx.correlationId,
          incidentId: existing.id,
        });
        return existing;
      }
      // A declare claim is only needed until the incident row exists (the row
      // itself carries the key and has a unique index). Allow stale takeover
      // so a crash between claim and persistence cannot block retries for days.
      const claimed = await this._idempotency.claim(
        params.teamId,
        params.idempotencyKey,
        undefined,
        { staleAfterMs: 5 * 60 * 1000 },
      );
      if (!claimed) {
        // Another request won the idempotency race - check repo again
        const existingAfterRace = await this._repo.findByIdempotencyKey(params.teamId, params.idempotencyKey);
        if (existingAfterRace) {
          logger.info("Coordinator", "DeclareIdempotentHitAfterRace", {
            correlationId: ctx.correlationId,
            incidentId: existingAfterRace.id,
          });
          return existingAfterRace;
        }
        // Race window: key claimed but incident not yet persisted. This should be rare.
        // Throw to let caller retry (they'll hit the repo check on retry).
        throw new Error("Idempotency key claimed by concurrent request; retry");
      }
    }
    try {
      const incident = Incident.declare(params);
      // Provisional commander at declare time: configured default, if provided.
      // Runs on the same object before first persist, so create/assign share
      // one write and one event batch.
      if (params.defaultCommanderId) {
        incident.assignRole(params.reporterId, IncidentRole.IncidentCommander, params.defaultCommanderId);
      }
      await this._repo.create(incident);
      if (params.idempotencyKey && this._repo.linkIdempotencyKey) {
        await this._repo.linkIdempotencyKey(incident.id, params.idempotencyKey);
      }
      await this._bus.publishAll(incident.pullEvents());
      logger.info("Coordinator", "Declared", {
        correlationId: ctx.correlationId,
        incidentId: incident.id,
        teamId: incident.teamId,
        severity: incident.severity,
      });
      return incident;
    } catch (error) {
      if (params.idempotencyKey) {
        await this._idempotency.release(params.teamId, params.idempotencyKey);
      }
      throw error;
    }
  }

  // ---------- generic mutation helper ----------

  private async mutate(
    ctx: CoordinatorContext,
    op: IncidentOperation,
    incidentId: IncidentId,
    fn: (incident: Incident) => unknown,
    options: { trustedInternal?: boolean } = {},
  ): Promise<Incident> {
    // Authorize before consuming an idempotency key, otherwise an unauthorized
    // actor can poison a legitimate actor's key and suppress their mutation.
    // Only explicit backend orchestration methods may opt into trustedInternal;
    // team isolation, aggregate invariants, persistence and event publication
    // remain enforced for those calls.
    const incident = await this.load(incidentId);
    this.ensureTeam(incident.teamId, ctx.teamId);
    if (!options.trustedInternal) {
      const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor, incident);
      if (!canPerform(level, op)) {
        logger.warn("Coordinator", "Unauthorized", {
          correlationId: ctx.correlationId,
          incidentId,
          op,
          userId: ctx.actor,
          level,
        });
        throw new IncidentAuthorizationError(op, level);
      }
    }
    if (ctx.idempotencyKey) {
      // Successful mutation keys remain permanent for the store's retention
      // window. Unlike the declare path (which can recover by looking up the
      // durable Incident row), a generic mutation cannot safely be replayed
      // merely because its claim is old: the original mutation may have
      // committed before the process crashed.
      const claimed = await this._idempotency.claim(
        ctx.teamId,
        `${op}:${ctx.idempotencyKey}`,
      );
      if (!claimed) {
        logger.info("Coordinator", "MutationIdempotentHit", {
          correlationId: ctx.correlationId,
          incidentId,
          op,
        });
        return incident;
      }
    }
    // Optimistic concurrency: at most one retry on a fresh snapshot. The
    // stale aggregate (with its uncommitted events) is discarded, so a
    // retried mutation can never publish phantom timeline entries. If an
    // operation fails before persistence, release its idempotency claim so a
    // corrected/retried request is not permanently suppressed. Once the
    // aggregate write commits, retain the key even if event publication fails.
    let persisted = false;
    try {
      for (let attempt = 1; ; attempt += 1) {
        const target = attempt === 1 ? incident : await this.load(incidentId);
        if (attempt > 1) {
          this.ensureTeam(target.teamId, ctx.teamId);
          // Membership may have changed while we held stale state — re-resolve
          // against the fresh snapshot and re-check before retrying.
          if (!options.trustedInternal) {
            const retryLevel = await this._membership.resolveLevel(ctx.teamId, ctx.actor, target);
            if (!canPerform(retryLevel, op)) {
              logger.warn("Coordinator", "Unauthorized", {
                correlationId: ctx.correlationId,
                incidentId,
                op,
                userId: ctx.actor,
                level: retryLevel,
              });
              throw new IncidentAuthorizationError(op, retryLevel);
            }
          }
        }
        try {
          await fn(target);
        } catch (error) {
          if (isStaleTransition(error) && attempt < 2) {
            logger.info("Coordinator", "StaleValidationRetry", {
              correlationId: ctx.correlationId,
              incidentId,
              op,
            });
            continue;
          }
          throw error;
        }
        try {
          await this._repo.update(target);
          persisted = true;
          await this._bus.publishAll(target.pullEvents());
          return target;
        } catch (error) {
          if (!(error instanceof IncidentVersionConflictError) || attempt >= 2) throw error;
          logger.info("Coordinator", "VersionConflictRetry", {
            correlationId: ctx.correlationId,
            incidentId,
            op,
            expectedVersion: error.expectedVersion,
            currentVersion: error.currentVersion,
          });
        }
      }
    } catch (error) {
      if (ctx.idempotencyKey && !persisted) {
        await this._idempotency.release(ctx.teamId, `${op}:${ctx.idempotencyKey}`).catch((releaseError) => {
          logger.warn("Coordinator", "IdempotencyReleaseFailed", {
            correlationId: ctx.correlationId,
            incidentId,
            op,
            error: releaseError instanceof Error ? releaseError.message : String(releaseError),
          });
        });
      }
      throw error;
    }
  }

  // ---------- channel ----------

  async attachChannel(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    channelId: SlackChannelId,
    channelName: string,
    permalink: string | null,
  ): Promise<Incident> {
    return this.mutate(ctx, "declare", incidentId, (i) => i.attachChannel(ctx.actor, channelId, channelName, permalink));
  }

  async setControlMessage(incidentId: IncidentId, teamId: TeamId, ts: MessageTs): Promise<Incident> {
    const incident = await this.load(incidentId);
    this.ensureTeam(incident.teamId, teamId);
    incident.setControlMessage(ts);
    await this._repo.update(incident);
    return incident;
  }

  /**
   * Links an existing incident to a channel (`/inc link`). Same-channel
   * calls are idempotent (returned untouched, no events).
   */
  async linkChannel(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    channelId: SlackChannelId,
    channelName: string,
  ): Promise<Incident> {
    const current = await this.load(incidentId);
    this.ensureTeam(current.teamId, ctx.teamId);
    if (current.channelId === channelId) {
      return current;
    }
    const owner = await this._repo.findByTeamAndChannel(ctx.teamId, channelId);
    if (owner && owner.id !== incidentId) {
      throw new IncidentChannelConflictError(channelId, owner.id);
    }
    return this.mutate(ctx, "link_channel", incidentId, (i) =>
      i.relinkChannel(ctx.actor, channelId, channelName),
    );
  }

  // ---------- core fields ----------

  async rename(ctx: CoordinatorContext, incidentId: IncidentId, title: string): Promise<Incident> {
    return this.mutate(ctx, "rename", incidentId, (i) => i.rename(ctx.actor, title));
  }

  async setSeverity(ctx: CoordinatorContext, incidentId: IncidentId, severity: IncidentSeverity): Promise<Incident> {
    return this.mutate(ctx, "change_severity", incidentId, (i) => i.setSeverity(ctx.actor, severity));
  }

  async changeStatus(ctx: CoordinatorContext, incidentId: IncidentId, status: IncidentStatus): Promise<Incident> {
    return this.mutate(ctx, "change_status", incidentId, (i) => i.changeStatus(ctx.actor, status));
  }

  // ---------- roles / participants ----------

  async assignRole(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    role: IncidentRole,
    assignee: SlackUserId,
  ): Promise<Incident> {
    const incident = await this.load(incidentId);
    this.ensureTeam(incident.teamId, ctx.teamId);
    const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor, incident);
    const occupied = (incident.currentRoles[role] ?? null) !== null;
    if (!canAssignRole(level, role, occupied)) {
      throw new IncidentAuthorizationError("assign_role", level);
    }
    return this.mutate(ctx, "assign_role", incidentId, (i) => {
      // Revalidate against the live target on every attempt: the seat may
      // have filled concurrently while we held stale state.
      if (!canAssignRole(level, role, (i.currentRoles[role] ?? null) !== null)) {
        throw new IncidentAuthorizationError("assign_role", level);
      }
      i.assignRole(ctx.actor, role, assignee);
    });
  }

  async unassignRole(ctx: CoordinatorContext, incidentId: IncidentId, role: IncidentRole): Promise<Incident> {
    return this.mutate(ctx, "assign_role", incidentId, (i) => i.unassignRole(ctx.actor, role));
  }

  /**
   * Accepts a role assignment (Accept button / acknowledge flow).
   * Allowed for the assignee themselves or commander level and above.
   * Idempotent: already-acknowledged returns the incident untouched.
   */
  async acknowledgeRole(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    role: IncidentRole,
  ): Promise<Incident> {
    const incident = await this.load(incidentId);
    this.ensureTeam(incident.teamId, ctx.teamId);
    const assignee = incident.currentRoles[role] ?? null;
    if (!assignee) throw new Error(`No assignee for role ${role}`);
    const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor, incident);
    if (ctx.actor !== assignee && !levelAtLeast(level, MembershipLevel.Commander)) {
      throw new IncidentAuthorizationError("acknowledge", level);
    }
    if (incident.assignmentState(role) === "active") {
      return incident;
    }
    incident.acknowledgeRole(ctx.actor, role);
    // Same optimistic-concurrency retry as mutate(): reload on conflict and
    // re-apply against fresh state (still valid here — assignment unchanged).
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this._repo.update(incident);
        await this._bus.publishAll(incident.pullEvents());
        break;
      } catch (error) {
        if (!(error instanceof IncidentVersionConflictError) || attempt >= 2) throw error;
        const fresh = await this.load(incidentId);
        if (fresh.assignmentState(role) === "active") return fresh;
        // The seat may have been reassigned while we held stale state — only
        // the current assignee (or commander+) may acknowledge the retry.
        const freshAssignee = fresh.currentRoles[role] ?? null;
        if (!freshAssignee) throw new Error(`No assignee for role ${role}`);
        if (ctx.actor !== freshAssignee) {
          const retryLevel = await this._membership.resolveLevel(ctx.teamId, ctx.actor, fresh);
          if (!levelAtLeast(retryLevel, MembershipLevel.Commander)) {
            throw new IncidentAuthorizationError("acknowledge", retryLevel);
          }
        }
        fresh.acknowledgeRole(ctx.actor, role);
        await this._repo.update(fresh);
        await this._bus.publishAll(fresh.pullEvents());
        return fresh;
      }
    }
    logger.info("Coordinator", "RoleAcknowledged", {
      correlationId: ctx.correlationId,
      incidentId,
      role,
      assignee,
    });
    return incident;
  }

  async addParticipant(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    userId: SlackUserId,
    source: "invited" | "interacted" = "invited",
  ): Promise<Incident> {
    return this.mutate(ctx, "view", incidentId, (i) => i.ensureParticipant(userId, source));
  }

  // ---------- updates / actions / follow-ups ----------

  async postUpdate(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    fields: { text: string; nextUpdateInMinutes?: number | null },
  ): Promise<Incident> {
    return this.mutate(ctx, "post_update", incidentId, (i) => i.postUpdate(ctx.actor, fields));
  }

  async createAction(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    params: { title: string; description?: string; assignee?: SlackUserId | null; priority?: string; dueAt?: Date | null },
  ): Promise<Incident> {
    return this.mutate(ctx, "create_action", incidentId, (i) => i.createAction(ctx.actor, params));
  }

  async updateAction(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    actionId: ActionId,
    patch: { status?: ActionStatus; assignee?: SlackUserId | null; title?: string; description?: string },
  ): Promise<Incident> {
    return this.mutate(ctx, "update_action", incidentId, (i) => i.updateAction(ctx.actor, actionId, patch));
  }

  async createFollowUp(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    params: { title: string; description?: string; assignee?: SlackUserId | null; dueAt?: Date | null },
  ): Promise<Incident> {
    return this.mutate(ctx, "create_followup", incidentId, (i) => i.createFollowUp(ctx.actor, params));
  }

  async updateFollowUp(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    followUpId: FollowUpId,
    patch: { status?: FollowUpStatus },
  ): Promise<Incident> {
    return this.mutate(ctx, "update_followup", incidentId, (i) => i.updateFollowUp(ctx.actor, followUpId, patch));
  }

  // ---------- escalation / handover / refs ----------

  async escalate(ctx: CoordinatorContext, incidentId: IncidentId, toUser: SlackUserId, reason: string): Promise<Incident> {
    return this.mutate(ctx, "escalate", incidentId, (i) => i.escalate(ctx.actor, toUser, reason));
  }

  async handover(ctx: CoordinatorContext, incidentId: IncidentId, newCommander: SlackUserId): Promise<Incident> {
    return this.mutate(ctx, "handover", incidentId, (i) => i.handover(ctx.actor, newCommander));
  }

  async addMessageRef(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    ref: { channelId: SlackChannelId; messageTs: MessageTs; threadTs: MessageTs | null; author: SlackUserId; text: string; permalink: string | null },
  ): Promise<Incident> {
    return this.mutate(ctx, "add_message_ref", incidentId, (i) => i.addMessageRef(ctx.actor, ref));
  }

  async setInvestigationId(ctx: CoordinatorContext, incidentId: IncidentId, investigationId: string | null): Promise<Incident> {
    return this.mutate(ctx, "set_investigation_id", incidentId, (i) => i.setInvestigationId(ctx.actor, investigationId));
  }

  /**
   * Links the primary Investigation created by the trusted provisioning
   * workflow. This is not the user-facing setInvestigationId operation:
   * provisioning is allowed for an authorized incident reporter (Member),
   * while manual reassociation requires Responder permission. Team isolation
   * and the aggregate's immutable-primary-link invariant still apply.
   */
  async setPrimaryInvestigationIdFromProvisioning(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    investigationId: string,
  ): Promise<Incident> {
    if (!investigationId.trim()) throw new Error("Primary investigation ID is required");
    return this.mutate(
      ctx,
      "set_investigation_id",
      incidentId,
      (incident) => incident.setInvestigationId(ctx.actor, investigationId),
      { trustedInternal: true },
    );
  }

  // ---------- external identity mapping ----------

  /**
   * Links an external incident identity to this incident.
   * Enforces database-level uniqueness via the dedicated ExternalIncidentIdentity collection.
   * Returns the incident with updated state, or throws if conflict detected.
   */
  async linkExternalIdentity(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    provider: string,
    providerAccountId: string,
    externalIncidentId: string,
    metadata?: Record<string, unknown>,
  ): Promise<Incident> {
    // Do not mutate the external-identity collection until the caller is
    // authorized against the incident and workspace.
    const target = await this.load(incidentId);
    this.ensureTeam(target.teamId, ctx.teamId);
    const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor, target);
    if (!canPerform(level, "link_external_identity")) {
      throw new IncidentAuthorizationError("link_external_identity", level);
    }

    // The dedicated mapping has a natural unique identity and is itself the
    // idempotency primitive for this operation. Do not let a stale generic UI
    // mutation claim block repair after a crash between the mapping write and
    // the Incident aggregate write.
    const recoveryContext: CoordinatorContext = {
      teamId: ctx.teamId,
      actor: ctx.actor,
      correlationId: ctx.correlationId,
    };

    // First, try to link in the dedicated collection (enforces uniqueness)
    const linkResult = await this._repo.linkExternalIdentity({
      teamId: ctx.teamId,
      provider,
      providerAccountId,
      externalIncidentId,
      internalIncidentId: incidentId,
      ...(metadata ? { metadata } : {}),
    });

    if (linkResult.kind === "conflict") {
      throw new Error(
        `External identity ${provider}:${providerAccountId}:${externalIncidentId} is already linked to incident ${linkResult.existingInternalIncidentId}`,
      );
    }

    // If already linked to this incident (idempotent), just reload and return
    if (linkResult.kind === "already_linked") {
      const current = await this.load(incidentId);
      this.ensureTeam(current.teamId, ctx.teamId);
      // The external identity collection and Incident aggregate are separate
      // writes. If a previous attempt persisted the mapping but crashed before
      // updating the aggregate, repair the aggregate on this replay.
      if (current.hasExternalIdentity(provider, providerAccountId, externalIncidentId)) {
        return current;
      }
      return this.mutate(recoveryContext, "link_external_identity", incidentId, (incident) => {
        incident.linkExternalIdentity(ctx.actor, provider, providerAccountId, externalIncidentId);
      });
    }

    // New link created - update the aggregate's local state. If the aggregate
    // mutation fails (for example, membership changed between the preflight
    // check and mutate's own authorization), compensate the newly-created
    // mapping. Replays of an existing mapping are intentionally not removed:
    // they may be repairing a prior crash between the two writes.
    try {
      return await this.mutate(recoveryContext, "link_external_identity", incidentId, (incident) => {
        incident.linkExternalIdentity(ctx.actor, provider, providerAccountId, externalIncidentId);
      });
    } catch (error) {
      if (linkResult.kind === "linked") {
        // A repository update may have committed before event publication
        // failed. Only compensate when a fresh read proves the aggregate does
        // NOT contain the link. On read failure, keep the mapping so a retry
        // can reconcile it rather than risking a committed aggregate without
        // its external identity row.
        let aggregateContainsLink = true;
        try {
          const latest = await this._repo.findById(incidentId);
          aggregateContainsLink = Boolean(
            latest?.hasExternalIdentity(provider, providerAccountId, externalIncidentId),
          );
        } catch {
          aggregateContainsLink = true;
        }

        if (!aggregateContainsLink) {
          const deleted = await this._repo.unlinkExternalIdentity({
            teamId: ctx.teamId,
            provider,
            providerAccountId,
            externalIncidentId,
            internalIncidentId: incidentId,
          });
          if (!deleted) {
            logger.warn("Coordinator", "ExternalIdentityLinkCompensationNotFound", {
              correlationId: ctx.correlationId,
              incidentId,
              provider,
              providerAccountId,
              externalIncidentId,
            });
          }
        }
      }
      throw error;
    }
  }

  /**
   * Unlinks an external incident identity from this incident.
   */
  async unlinkExternalIdentity(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    provider: string,
    providerAccountId: string,
    externalIncidentId: string,
  ): Promise<Incident> {
    // Authorization must precede the lookup/delete sequence so an
    // unauthorized actor cannot mutate shared identity mappings.
    const target = await this.load(incidentId);
    this.ensureTeam(target.teamId, ctx.teamId);
    const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor, target);
    if (!canPerform(level, "unlink_external_identity")) {
      throw new IncidentAuthorizationError("unlink_external_identity", level);
    }

    const owner = await this._repo.findIncidentByExternalIdentity({
      teamId: ctx.teamId,
      provider,
      providerAccountId,
      externalIncidentId,
    });
    if (owner && owner !== incidentId) {
      throw new Error(
        `External identity ${provider}:${providerAccountId}:${externalIncidentId} belongs to incident ${owner}`,
      );
    }

    // The two persisted sides are naturally idempotent. Bypass a generic
    // mutation claim so a retry can finish unlinking after a crash between
    // the aggregate write and deleting the mapping row.
    const recoveryContext: CoordinatorContext = {
      teamId: ctx.teamId,
      actor: ctx.actor,
      correlationId: ctx.correlationId,
    };

    const aggregateHasIdentity = target.hasExternalIdentity(provider, providerAccountId, externalIncidentId);
    if (!aggregateHasIdentity && owner !== incidentId) {
      throw new Error(
        `External identity ${provider}:${providerAccountId}:${externalIncidentId} not found on incident ${incidentId}`,
      );
    }

    // Remove aggregate state first. If the process crashes before deleting the
    // unique mapping row, a retry can still find owner===incidentId and finish
    // the cleanup. Deleting the mapping first could strand stale aggregate data.
    if (aggregateHasIdentity) {
      await this.mutate(recoveryContext, "unlink_external_identity", incidentId, (incident) => {
        incident.unlinkExternalIdentity(ctx.actor, provider, providerAccountId, externalIncidentId);
      });
    }

    if (owner === incidentId) {
      await this._repo.unlinkExternalIdentity({
        teamId: ctx.teamId,
        provider,
        providerAccountId,
        externalIncidentId,
        internalIncidentId: incidentId,
      });
    }

    return this.load(incidentId);
  }

  /**
   * Syncs the incident's external identities with the persisted state.
   * Useful for reconciliation after recovery or migration.
   */
  async syncExternalIdentities(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
  ): Promise<Incident> {
    const identities = await this._repo.listExternalIdentities(ctx.teamId, incidentId);
    return this.mutate(ctx, "sync_external_identities", incidentId, (incident) => {
      incident.syncExternalIdentities(identities);
    });
  }

  // ---------- resolution lifecycle ----------

  async resolve(
    ctx: CoordinatorContext,
    incidentId: IncidentId,
    packet: { summary: string; affectedService?: string; mitigation?: string },
  ): Promise<Incident> {
    return this.mutate(ctx, "resolve", incidentId, (i) => i.resolve(ctx.actor, packet));
  }

  async cancel(ctx: CoordinatorContext, incidentId: IncidentId, reason: string): Promise<Incident> {
    return this.mutate(ctx, "cancel", incidentId, (i) => i.cancel(ctx.actor, reason));
  }

  async close(ctx: CoordinatorContext, incidentId: IncidentId): Promise<Incident> {
    return this.mutate(ctx, "close", incidentId, (i) => i.close(ctx.actor));
  }

  // ---------- queries ----------

  async get(incidentId: IncidentId, teamId: TeamId): Promise<Incident> {
    const incident = await this.load(incidentId);
    this.ensureTeam(incident.teamId, teamId);
    return incident;
  }

  async findByChannel(teamId: TeamId, channelId: SlackChannelId): Promise<Incident | null> {
    return this._repo.findByTeamAndChannel(teamId, channelId);
  }

  async listOpen(teamId: TeamId): Promise<Incident[]> {
    return this._repo.findOpenByTeam(teamId);
  }

  // ---------- private ----------

  private async load(id: IncidentId): Promise<Incident> {
    const incident = await this._repo.findById(id);
    if (!incident) throw new Error(`Incident not found: ${id}`);
    return incident;
  }

  private ensureTeam(actual: TeamId, expected: TeamId): void {
    if (actual !== expected) {
      throw new Error("Incident belongs to a different team; the incident is in a different workspace");
    }
  }

  private async authorize(ctx: CoordinatorContext, op: IncidentOperation): Promise<void> {
    const level = await this._membership.resolveLevel(ctx.teamId, ctx.actor);
    if (!canPerform(level, op)) throw new IncidentAuthorizationError(op, level);
  }
}

/**
 * Detects an invalid-transition error structurally (by name) so the incident
 * bounded context stays independent of the lifecycle module owning the class.
 */
function isStaleTransition(error: unknown): boolean {
  return error instanceof Error && error.name === "InvalidIncidentTransitionError";
}
