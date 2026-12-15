/**
 * Incident Domain - Correlation Decisions
 *
 * Provider-independent correlation logic for matching external signals
 * to existing incidents or creating new ones.
 *
 * This service encapsulates the decision matrix that was previously
 * scattered across adapters and handlers. It is:
 * - Deterministic: same inputs always produce same decision
 * - Provider-agnostic: works with Slack, PagerDuty, GitHub, etc.
 * - Testable: pure functions with no side effects
 * - Extensible: new providers add new matchers without changing core logic
 */

import type { IncidentId, TeamId } from "./types.js";
import type { IIncidentRepository } from "./IncidentRepository.js";

/**
 * External identity parameters for correlation.
 * These are the minimum fields needed to look up an existing incident.
 */
export interface CorrelationIdentity {
  readonly teamId: TeamId;
  readonly provider: string;
  readonly providerAccountId: string;
  readonly externalIncidentId: string;
}

/**
 * Additional context for correlation decisions.
 * Used for fuzzy matching and confidence scoring.
 */
export interface CorrelationContext {
  /** Human-readable title/description from the signal */
  readonly title?: string;
  /** Service names mentioned in the signal */
  readonly services?: readonly string[];
  /** Tags from the signal */
  readonly tags?: readonly string[];
  /** Severity hint from the signal */
  readonly severity?: string;
  /** Timestamp of the signal */
  readonly signalTimestamp?: Date;
}

/**
 * Result of a correlation decision.
 * Each variant represents a clear action the caller should take.
 */
export type CorrelationDecision =
  | { readonly kind: "MATCH_EXISTING_INCIDENT"; readonly incidentId: IncidentId; readonly confidence: number; readonly reason: string }
  | { readonly kind: "CREATE_NEW_INCIDENT"; readonly reason: string }
  | { readonly kind: "NEEDS_REVIEW"; readonly candidates: readonly IncidentCandidate[]; readonly reason: string }
  | { readonly kind: "IGNORE_SIGNAL"; readonly reason: string };

/**
 * Candidate incident for NEEDS_REVIEW decisions.
 * Provides enough context for a human to choose.
 */
export interface IncidentCandidate {
  readonly incidentId: IncidentId;
  readonly title: string;
  readonly status: string;
  readonly severity: string;
  readonly createdAt: Date;
  readonly matchedIdentities: readonly CorrelationIdentity[];
  readonly matchConfidence: number;
  /** Human-readable reason for the match (for display in NEEDS_REVIEW) */
  readonly reason: string;
}

/**
 * Configuration for correlation behavior.
 */
export interface CorrelationConfig {
  /** Maximum time window for fuzzy title matching (default: 30 minutes) */
  readonly fuzzyTimeWindowMs: number;
  /** Minimum confidence threshold for MATCH_EXISTING_INCIDENT (default: 0.8) */
  readonly autoMatchThreshold: number;
  /** Minimum confidence threshold for NEEDS_REVIEW (default: 0.4) */
  readonly reviewThreshold: number;
  /** Maximum candidates to return for NEEDS_REVIEW (default: 5) */
  readonly maxCandidates: number;
}

/**
 * Default correlation configuration.
 */
export const DEFAULT_CORRELATION_CONFIG: CorrelationConfig = {
  fuzzyTimeWindowMs: 30 * 60 * 1000, // 30 minutes
  autoMatchThreshold: 0.8,
  reviewThreshold: 0.4,
  maxCandidates: 5,
};

/**
 * CorrelationDecisions - Pure, provider-independent correlation logic.
 *
 * Usage:
 *   const decisions = new CorrelationDecisions(repository, config);
 *   const decision = await decisions.decide(identity, context);
 *
 *   switch (decision.kind) {
 *     case "MATCH_EXISTING_INCIDENT":
 *       // Link signal to decision.incidentId
 *       break;
 *     case "CREATE_NEW_INCIDENT":
 *       // Provision new incident
 *       break;
 *     case "NEEDS_REVIEW":
 *       // Present decision.candidates to user
 *       break;
 *     case "IGNORE_SIGNAL":
 *       // Drop signal (e.g., duplicate, noise)
 *       break;
 *   }
 */
export class CorrelationDecisions {
  constructor(
    private readonly repository: IIncidentRepository,
    private readonly config: CorrelationConfig = DEFAULT_CORRELATION_CONFIG,
  ) {}

  /**
   * Makes a correlation decision for the given external identity and context.
   *
   * Decision priority:
   * 1. Exact external identity match -> MATCH_EXISTING_INCIDENT (confidence 1.0)
   * 2. High-confidence fuzzy match -> MATCH_EXISTING_INCIDENT (confidence >= autoMatchThreshold)
   * 3. Medium-confidence fuzzy matches -> NEEDS_REVIEW (confidence >= reviewThreshold)
   * 4. Low confidence -> CREATE_NEW_INCIDENT
   * 5. Signal marked as noise -> IGNORE_SIGNAL
   */
  async decide(
    identity: CorrelationIdentity,
    context: CorrelationContext = {},
  ): Promise<CorrelationDecision> {
    // 1. Check for exact external identity match (highest priority)
    const exactMatch = await this.repository.findIncidentByExternalIdentity(identity);
    if (exactMatch) {
      return {
        kind: "MATCH_EXISTING_INCIDENT",
        incidentId: exactMatch,
        confidence: 1.0,
        reason: `Exact external identity match: ${identity.provider}:${identity.providerAccountId}:${identity.externalIncidentId}`,
      };
    }

    // 2. Find fuzzy matches based on context
    const candidates = await this.findFuzzyCandidates(identity, context);

    if (candidates.length === 0) {
      // No matches at all - create new incident
      return {
        kind: "CREATE_NEW_INCIDENT",
        reason: "No existing incidents match the signal",
      };
    }

    // 3. Check highest confidence candidate (candidates is guaranteed non-empty here)
    const bestCandidate = candidates[0]!;

    if (bestCandidate.matchConfidence >= this.config.autoMatchThreshold) {
      // High confidence - auto-match
      return {
        kind: "MATCH_EXISTING_INCIDENT",
        incidentId: bestCandidate.incidentId,
        confidence: bestCandidate.matchConfidence,
        reason: `High-confidence fuzzy match (${(bestCandidate.matchConfidence * 100).toFixed(0)}%): ${bestCandidate.reason}`,
      };
    }

    if (bestCandidate.matchConfidence >= this.config.reviewThreshold) {
      // Medium confidence - needs human review
      return {
        kind: "NEEDS_REVIEW",
        candidates: candidates.slice(0, this.config.maxCandidates),
        reason: `Ambiguous match (${(bestCandidate.matchConfidence * 100).toFixed(0)}% confidence). Multiple incidents may be related.`,
      };
    }

    // Low confidence - create new incident
    return {
      kind: "CREATE_NEW_INCIDENT",
      reason: `Low-confidence matches found (best: ${(bestCandidate.matchConfidence * 100).toFixed(0)}%). Creating new incident.`,
    };
  }

  /**
   * Finds fuzzy candidate incidents based on context.
   * Returns candidates sorted by match confidence (highest first).
   */
  private async findFuzzyCandidates(
    identity: CorrelationIdentity,
    context: CorrelationContext,
  ): Promise<IncidentCandidate[]> {
    const candidates: IncidentCandidate[] = [];
    const now = new Date();
    const timeWindowStart = new Date(now.getTime() - this.config.fuzzyTimeWindowMs);

    // Strategy 1: Find incidents with same provider (different external ID)
    // This catches cases where the same external system has multiple incidents
    // for the same underlying issue (e.g., PagerDuty parent/child incidents)
    const sameProviderIncidents = await this.findIncidentsByProvider(identity.teamId, identity.provider);
    for (const incident of sameProviderIncidents) {
      const confidence = this.calculateProviderConfidence(incident, context);
      if (confidence > 0) {
        candidates.push({
          incidentId: incident.id,
          title: incident.title,
          status: incident.status,
          severity: incident.severity,
          createdAt: incident.createdAt,
          matchedIdentities: [
            {
              teamId: identity.teamId,
              provider: identity.provider,
              providerAccountId: identity.providerAccountId,
              externalIncidentId: incident.externalIdentities?.find((e) => e.provider === identity.provider)?.externalIncidentId ?? "",
            },
          ],
          matchConfidence: confidence,
          reason: `Same provider (${identity.provider})`,
        });
      }
    }

    // Strategy 2: Time-window + service/tag overlap
    const recentIncidents = await this.repository.findOpenByTeam(identity.teamId);
    for (const incident of recentIncidents) {
      if (incident.createdAt < timeWindowStart) continue;

      const confidence = this.calculateContextConfidence(incident, context);
      if (confidence > 0) {
        candidates.push({
          incidentId: incident.id,
          title: incident.title,
          status: incident.status,
          severity: incident.severity,
          createdAt: incident.createdAt,
          matchedIdentities: [],
          matchConfidence: confidence,
          reason: this.describeContextMatch(incident, context),
        });
      }
    }

    // Sort by confidence descending
    return candidates.sort((a, b) => b.matchConfidence - a.matchConfidence);
  }

  /**
   * Finds incidents linked to a specific provider.
   * This is a helper that scans open incidents for the provider.
   */
  private async findIncidentsByProvider(teamId: TeamId, provider: string): Promise<Array<{
    id: IncidentId;
    title: string;
    status: string;
    severity: string;
    createdAt: Date;
    externalIdentities: ReadonlyArray<{ provider: string; externalIncidentId: string }>;
  }>> {
    const openIncidents = await this.repository.findOpenByTeam(teamId);
    return openIncidents
      .filter((inc) => inc.externalIdentities && inc.externalIdentities.some((e) => e.provider === provider))
      .map((inc) => ({
        id: inc.id,
        title: inc.title,
        status: inc.status,
        severity: inc.severity,
        createdAt: inc.createdAt,
        externalIdentities: inc.externalIdentities.map((e) => ({ provider: e.provider, externalIncidentId: e.externalIncidentId })),
      }));
  }

  /**
   * Calculates confidence based on provider match.
   */
  private calculateProviderConfidence(
    incident: { externalIdentities: ReadonlyArray<{ provider: string; externalIncidentId: string }> },
    context: CorrelationContext,
  ): number {
    let confidence = 0.3; // Base confidence for same provider

    // Boost if severity matches (need to get severity from incident - not available here)
    // For now, just base provider match

    return Math.min(confidence, 0.7); // Cap provider-only confidence
  }

  /**
   * Calculates confidence based on context overlap (services, tags, title).
   * Uses weighted sum (not average) so strong matches aren't diluted by factor count.
   */
  private calculateContextConfidence(
    incident: { title: string; severity: string; tags?: readonly string[] },
    context: CorrelationContext,
  ): number {
    let confidence = 0;

    // Title similarity (simple word overlap) - highest weight
    if (context.title) {
      const titleWords = new Set(context.title.toLowerCase().split(/\s+/).filter((w) => w.length > 2));
      const incidentWords = new Set(incident.title.toLowerCase().split(/\s+/).filter((w) => w.length > 2));
      const intersection = [...titleWords].filter((w) => incidentWords.has(w));
      const union = new Set([...titleWords, ...incidentWords]);
      const jaccard = intersection.length / union.size;

      // Boost significantly for strong title matches
      if (jaccard > 0.5) {
        confidence += 0.5; // Very strong title match
      } else if (jaccard > 0.2) {
        confidence += 0.3; // Moderate title match
      } else if (jaccard > 0) {
        confidence += 0.15; // Weak title match
      }
    }

    // Service overlap - check against tags (if available)
    if (context.services && context.services.length > 0 && incident.tags) {
      const incidentTags = new Set(incident.tags.map((t) => t.toLowerCase()));
      const contextServices = new Set(context.services.map((s) => s.toLowerCase()));
      const serviceOverlap = [...contextServices].filter((s) => incidentTags.has(s));
      if (serviceOverlap.length > 0) {
        confidence += 0.25 * (serviceOverlap.length / contextServices.size);
      }
    }

    // Tag overlap
    if (context.tags && context.tags.length > 0 && incident.tags) {
      const incidentTags = new Set(incident.tags.map((t) => t.toLowerCase()));
      const contextTags = new Set(context.tags.map((t) => t.toLowerCase()));
      const tagOverlap = [...contextTags].filter((t) => incidentTags.has(t));
      if (tagOverlap.length > 0) {
        confidence += 0.15 * (tagOverlap.length / contextTags.size);
      }
    }

    // Severity match
    if (context.severity && incident.severity === context.severity) {
      confidence += 0.1;
    }

    // Time proximity (already filtered by time window)
    confidence += 0.05;

    // Cap at 1.0
    return Math.min(confidence, 1.0);
  }

  /**
   * Generates a human-readable reason for the context match.
   */
  private describeContextMatch(
    incident: { title: string; severity: string; tags?: readonly string[] },
    context: CorrelationContext,
  ): string {
    const reasons: string[] = [];
    if (context.title) {
      const titleWords = new Set(context.title.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
      const incidentWords = new Set(incident.title.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
      const intersection = [...titleWords].filter((w) => incidentWords.has(w));
      if (intersection.length > 0) reasons.push(`title overlap: ${intersection.join(", ")}`);
    }
    if (context.services) reasons.push(`services: ${context.services.join(", ")}`);
    if (context.tags) reasons.push(`tags: ${context.tags.join(", ")}`);
    if (context.severity) reasons.push(`severity: ${context.severity}`);
    return reasons.length > 0 ? reasons.join("; ") : "time proximity";
  }
}