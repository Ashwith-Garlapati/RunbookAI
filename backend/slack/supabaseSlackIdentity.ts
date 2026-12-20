/**
 * Extract Slack OIDC identifiers from the server-verified Supabase user.
 *
 * Supabase's Slack OIDC provider stores the Slack user ID as provider_id
 * (and the OIDC subject), while the workspace/team ID is a custom identity
 * claim. user_metadata is intentionally not used because users can edit it.
 */
export interface SupabaseIdentityLike {
  provider?: string;
  provider_id?: string | null;
  identity_data?: Record<string, unknown> | null;
}

export interface SupabaseUserWithIdentities {
  identities?: SupabaseIdentityLike[] | null;
}

export interface SupabaseSlackIdentity {
  teamId: string;
  userId: string;
  teamName: string | null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

export function getSupabaseSlackIdentity(
  user: SupabaseUserWithIdentities,
): SupabaseSlackIdentity | null {
  // Prefer the current Slack OIDC provider. Accept the legacy provider key
  // for existing accounts that may still have a legacy Slack identity linked.
  const identity =
    user.identities?.find((candidate) => candidate.provider === "slack_oidc") ??
    user.identities?.find((candidate) => candidate.provider === "slack");

  if (!identity) return null;

  const claims = identity.identity_data ?? {};
  const teamId = nonEmptyString(claims["https://slack.com/team_id"]);
  // Slack OIDC's provider ID is the Slack user ID. Supabase also represents
  // that value as the OIDC subject in identity_data.
  const userId =
    nonEmptyString(identity.provider_id) ??
    nonEmptyString(claims["https://slack.com/user_id"]) ??
    nonEmptyString(claims.sub);

  if (!teamId || !userId) return null;

  return {
    teamId,
    userId,
    teamName: nonEmptyString(claims["https://slack.com/team_name"]),
  };
}
