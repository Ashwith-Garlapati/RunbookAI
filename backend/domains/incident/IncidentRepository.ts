/**
 * Incident Domain - Persistence + membership contracts.
 *
 * Infrastructure depends on these, never the reverse.
 */

import type { Incident } from "./Incident.js";
import type { IncidentId, TeamId, SlackChannelId, SlackUserId, IdempotencyKey } from "./types.js";
import { MembershipLevel, IncidentRole } from "./IncidentRoles.js";

/**
 * Result of linking an external identity to an incident.
 */
export type ExternalIdentityLinkResult =
  | { kind: "linked"; incidentId: IncidentId }                    // New link created
  | { kind: "already_linked"; incidentId: IncidentId }           // Idempotent: same incident already owns it
  | { kind: "conflict"; incidentId: IncidentId; existingInternalIncidentId: IncidentId }; // Different incident owns it

export interface IIncidentRepository {
  create(incident: Incident): Promise<Incident>;
  update(incident: Incident): Promise<Incident>;
  findById(id: IncidentId): Promise<Incident | null>;
  findByTeamAndChannel(teamId: TeamId, channelId: SlackChannelId): Promise<Incident | null>;
  findByIdempotencyKey(teamId: TeamId, key: IdempotencyKey): Promise<Incident | null>;
  findOpenByTeam(teamId: TeamId): Promise<Incident[]>;
  listByTeam(teamId: TeamId, limit?: number): Promise<Incident[]>;
  /** Optional: links a declare idempotency key for findByIdempotencyKey. */
  linkIdempotencyKey?(incidentId: IncidentId, key: IdempotencyKey): Promise<void>;
  /** Links an external identity to an incident. Enforces uniqueness. */
  linkExternalIdentity(params: {
    teamId: TeamId;
    provider: string;
    providerAccountId: string;
    externalIncidentId: string;
    internalIncidentId: IncidentId;
    metadata?: Record<string, unknown>;
  }): Promise<ExternalIdentityLinkResult>;
  /** Unlinks an external identity from an incident. */
  unlinkExternalIdentity(params: {
    teamId: TeamId;
    provider: string;
    providerAccountId: string;
    externalIncidentId: string;
    internalIncidentId: IncidentId;
  }): Promise<boolean>;
  /** Finds the incident ID linked to an external identity. */
  findIncidentByExternalIdentity(params: {
    teamId: TeamId;
    provider: string;
    providerAccountId: string;
    externalIncidentId: string;
  }): Promise<IncidentId | null>;
  /** Lists all external identities for an incident. */
  listExternalIdentities(teamId: TeamId, incidentId: IncidentId): Promise<Array<{
    provider: string;
    providerAccountId: string;
    externalIncidentId: string;
    linkedAt: Date;
    metadata: Record<string, unknown>;
  }>>;
}

/**
 * Thrown when a conditional versioned write matches nothing: another writer
 * committed a newer version first. Never leaks partial state — the caller's
 * in-memory aggregate is discarded and the operation may retry on fresh data.
 */
export class IncidentVersionConflictError extends Error {
  readonly incidentId: IncidentId;
  readonly expectedVersion: number;
  readonly currentVersion: number | null;

  constructor(incidentId: IncidentId, expectedVersion: number, currentVersion: number | null = null) {
    super(
      `Version conflict on incident ${incidentId}: expected version ${expectedVersion}` +
        (currentVersion === null ? "" : `, current is ${currentVersion}`),
    );
    this.name = "IncidentVersionConflictError";
    this.incidentId = incidentId;
    this.expectedVersion = expectedVersion;
    this.currentVersion = currentVersion;
  }
}

/**
 * Thrown when a channel is already linked to a different incident.
 * Lets callers (e.g. runLink) tell the user exactly what is wrong
 * instead of falling through to a generic retry prompt.
 */
export class IncidentChannelConflictError extends Error {
  readonly channelId: SlackChannelId;
  readonly ownerIncidentId: IncidentId;

  constructor(channelId: SlackChannelId, ownerIncidentId: IncidentId) {
    super(`Channel ${channelId} is already linked to incident ${ownerIncidentId}`);
    this.name = "IncidentChannelConflictError";
    this.channelId = channelId;
    this.ownerIncidentId = ownerIncidentId;
  }
}

/** Idempotency record for Slack deliveries and mutating UI actions. */
export interface IIdempotencyStore {
  /**
   * Atomically claims a key. Returns true when this caller owns the key
   * (first delivery), false when it was already claimed (duplicate).
   *
   * `options.staleAfterMs` lets a caller reclaim a key whose owner died
   * before recording the result (e.g. a process crash between claim and
   * persistence). Callers that need permanent delivery dedupe omit it.
   */
  claim(
    teamId: TeamId,
    key: IdempotencyKey,
    ttlSeconds?: number,
    options?: { staleAfterMs?: number },
  ): Promise<boolean>;
  release(teamId: TeamId, key: IdempotencyKey): Promise<void>;
}

export interface IMembershipResolver {
  resolveLevel(teamId: TeamId, slackUserId: SlackUserId, incident?: Incident): Promise<MembershipLevel>;
}

/**
 * Default resolver: env-configured owners/admins win, the incident's
 * current commander acts as commander for that incident, everyone else
 * is a member. Teams can inject their own resolver (HRIS/IdP backed).
 */
export class DefaultMembershipResolver implements IMembershipResolver {
  private readonly _owners: Set<string>;
  private readonly _admins: Set<string>;

  constructor(owners: string[] = [], admins: string[] = []) {
    this._owners = new Set(owners);
    this._admins = new Set(admins);
  }

  async resolveLevel(teamId: TeamId, slackUserId: SlackUserId, incident?: Incident): Promise<MembershipLevel> {
    const key = `${teamId}:${slackUserId}`;
    if (this._owners.has(key) || this._owners.has(slackUserId)) return MembershipLevel.Owner;
    if (this._admins.has(key) || this._admins.has(slackUserId)) return MembershipLevel.Admin;
    if (incident) {
      if (incident.currentRoles[IncidentRole.IncidentCommander] === slackUserId) {
        return MembershipLevel.Commander;
      }
      if (incident.participants.some((p) => p.userId === slackUserId)) {
        return MembershipLevel.Responder;
      }
    }
    return MembershipLevel.Member;
  }
}
