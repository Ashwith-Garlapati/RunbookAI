/**
 * Incident Domain - Authorization matrix.
 *
 * Slack identity is NEVER trusted alone: callers resolve a Slack user to a
 * MembershipLevel first (workspace membership + incident-scoped commander
 * override), then check the operation matrix here, server-side.
 */

import { IncidentRole, MembershipLevel, levelAtLeast } from "./IncidentRoles.js";

export type IncidentOperation =
  | "declare"
  | "view"
  | "post_update"
  | "add_message_ref"
  | "set_investigation_id"
  | "create_action"
  | "update_action"
  | "create_followup"
  | "update_followup"
  | "change_severity"
  | "change_status"
  | "assign_role"
  | "acknowledge"
  | "assign_commander"
  | "escalate"
  | "handover"
  | "rename"
  | "link_channel"
  | "resolve"
  | "cancel"
  | "close"
  | "link_external_identity"
  | "unlink_external_identity"
  | "sync_external_identities";

const MINIMUM_LEVEL: Readonly<Record<IncidentOperation, MembershipLevel>> = {
  declare: MembershipLevel.Member,
  view: MembershipLevel.Member,
  post_update: MembershipLevel.Member,
  add_message_ref: MembershipLevel.Member,
  set_investigation_id: MembershipLevel.Responder,
  create_action: MembershipLevel.Responder,
  update_action: MembershipLevel.Responder,
  create_followup: MembershipLevel.Responder,
  update_followup: MembershipLevel.Responder,
  change_severity: MembershipLevel.Responder,
  change_status: MembershipLevel.Responder,
  assign_role: MembershipLevel.Responder,
  acknowledge: MembershipLevel.Member,
  assign_commander: MembershipLevel.Commander,
  escalate: MembershipLevel.Responder,
  handover: MembershipLevel.Commander,
  rename: MembershipLevel.Responder,
  link_channel: MembershipLevel.Responder,
  resolve: MembershipLevel.Commander,
  cancel: MembershipLevel.Commander,
  close: MembershipLevel.Commander,
  link_external_identity: MembershipLevel.Responder,
  unlink_external_identity: MembershipLevel.Responder,
  sync_external_identities: MembershipLevel.Responder,
};

export function canPerform(level: MembershipLevel, op: IncidentOperation): boolean {
  return levelAtLeast(level, MINIMUM_LEVEL[op]);
}

/**
 * Incident Commander assignment rule:
 * - vacant seat: responder level and above (reporter can take/fill it)
 * - occupied seat (reassign over someone): commander level and above
 *   (current commander, admin, owner). Members can never assign.
 */
export function canAssignRole(level: MembershipLevel, _role: IncidentRole, occupied: boolean): boolean {
  if (!occupied) return levelAtLeast(level, MembershipLevel.Responder);
  return levelAtLeast(level, MembershipLevel.Commander);
}

export class IncidentAuthorizationError extends Error {
  readonly operation: IncidentOperation;
  constructor(operation: IncidentOperation, level: MembershipLevel) {
    super(`Membership level "${level}" may not perform "${operation}"`);
    this.name = "IncidentAuthorizationError";
    this.operation = operation;
  }
}

/**
 * Failures that can never succeed on retry: permission denials and domain
 * validation failures (same client-error class the API maps to 400).
 * Job runners must send these straight to terminal handling.
 */
const NON_RETRYABLE_MESSAGE = /Invalid|required|Only |Cannot |already|No assignee/i;

export function isNonRetryable(error: unknown): boolean {
  if (error instanceof IncidentAuthorizationError) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return NON_RETRYABLE_MESSAGE.test(message);
}
