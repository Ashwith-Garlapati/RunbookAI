/**
 * Investigation Domain - Authorization matrix.
 *
 * Slack identity is NEVER trusted alone: callers resolve a Slack user to a
 * MembershipLevel first (workspace membership + incident-scoped commander
 * override), then check the operation matrix here, server-side.
 *
 * This mirrors the Incident domain's authorization model but tailored for
 * investigation operations.
 */

import { MembershipLevel, levelAtLeast } from "../incident/IncidentRoles.js";

export type InvestigationOperation =
  | "create"
  | "view"
  | "start"
  | "change_status"
  | "resolve"
  | "reopen"
  | "complete"
  | "archive"
  | "attach_evidence"
  | "add_finding"
  | "attach_runbook"
  | "generate_report"
  | "update_metadata"
  | "associate_conversation";

export const MINIMUM_LEVEL: Readonly<Record<InvestigationOperation, MembershipLevel>> = {
  create: MembershipLevel.Member,
  view: MembershipLevel.Member,
  start: MembershipLevel.Responder,
  change_status: MembershipLevel.Responder,
  resolve: MembershipLevel.Commander,
  reopen: MembershipLevel.Commander,
  complete: MembershipLevel.Responder,
  archive: MembershipLevel.Commander,
  attach_evidence: MembershipLevel.Responder,
  add_finding: MembershipLevel.Responder,
  attach_runbook: MembershipLevel.Responder,
  generate_report: MembershipLevel.Responder,
  update_metadata: MembershipLevel.Responder,
  associate_conversation: MembershipLevel.Member,
};

export function canPerformInvestigation(level: MembershipLevel, op: InvestigationOperation): boolean {
  return levelAtLeast(level, MINIMUM_LEVEL[op]);
}

export class InvestigationAuthorizationError extends Error {
  readonly operation: InvestigationOperation;
  readonly requiredLevel: MembershipLevel;
  readonly actualLevel: MembershipLevel;

  constructor(operation: InvestigationOperation, requiredLevel: MembershipLevel, actualLevel: MembershipLevel) {
    super(`Insufficient permission for "${operation}": requires ${requiredLevel}, got ${actualLevel}`);
    this.name = "InvestigationAuthorizationError";
    this.operation = operation;
    this.requiredLevel = requiredLevel;
    this.actualLevel = actualLevel;
  }
}