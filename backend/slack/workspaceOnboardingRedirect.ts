/**
 * Build the post-install destination for a verified workspace-scoped Slack
 * installation. The invitation page performs its own authenticated access
 * check, so this URL carries only the workspace identifier, never identity.
 */
export function buildTeamInvitationRedirect(
  frontendBaseUrl: string,
  workspaceId: string,
): string {
  const normalizedWorkspaceId = workspaceId.trim();
  if (!normalizedWorkspaceId) {
    throw new Error("workspaceId is required for the team invitation redirect");
  }

  const destination = new URL("/invite-team", frontendBaseUrl);
  destination.searchParams.set("workspaceId", normalizedWorkspaceId);
  return destination.toString();
}
