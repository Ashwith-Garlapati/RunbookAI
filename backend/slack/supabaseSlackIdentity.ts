/**
 * Extract Slack OIDC identifiers from the server-verified Supabase user.
 *
 * Supabase stores Slack's standard OIDC subject/provider_id and places
 * provider-specific custom claims under identity_data.custom_claims.
 * user_metadata is deliberately not used because users can edit it.
 */
export interface SupabaseIdentityLike {
  provider?: string;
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

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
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

  const identityData = identity.identity_data ?? {};
  // Supabase nests provider-specific claims under custom_claims. Retain the
  // flat lookup as a compatibility fallback for previously stored identities.
  const customClaims = asRecord(identityData.custom_claims);
  const teamId =
    nonEmptyString(customClaims["https://slack.com/team_id"]) ??
    nonEmptyString(identityData["https://slack.com/team_id"]);

  // Slack's OIDC subject identifies the Slack user. Supabase also exposes it
  // as identity_data.provider_id in the stored provider identity.
  const userId =
    nonEmptyString(identityData.provider_id) ??
    nonEmptyString(identityData.sub) ??
    nonEmptyString(customClaims["https://slack.com/user_id"]) ??
    nonEmptyString(identityData["https://slack.com/user_id"]);

  if (!teamId || !userId) return null;

  return {
    teamId,
    userId,
    teamName:
      nonEmptyString(customClaims["https://slack.com/team_name"]) ??
      nonEmptyString(identityData["https://slack.com/team_name"]),
  };
}
