/**
 * Shared workspace-resolution client.
 *
 * Single place that talks to the backend's `POST /api/auth/resolve-workspaces`
 * endpoint. Both the Slack OIDC callback and the email OTP verification flow
 * use this module so authentication methods share one resolution mechanism.
 *
 * Trust boundary: the backend verifies the Supabase JWT and performs Slack
 * membership validation server-side. We only ever send the session's access
 * token — never user IDs, workspace IDs, or the service-role key.
 */

export interface ResolvedWorkspace {
  teamId: string;
  teamName: string;
  connected: boolean;
}

export interface PartialResolutionError {
  teamId: string;
  code: string;
  message: string;
  retryable: boolean;
}

export type WorkspaceResolutionResult =
  | { kind: "ok"; workspaces: ResolvedWorkspace[]; redirectTo: string }
  | { kind: "unauthorized" }
  | { kind: "email_unverified" }
  | { kind: "temporary"; message: string }
  | { kind: "configuration"; message: string }
  | { kind: "network"; message: string };

/**
 * Backend base URL from env.
 *
 * The local RunbookAI backend dev server runs on port 4000. Keep the URL
 * configurable for tunnels and deployed environments, but do not silently
 * send browser API requests to the Next.js frontend port.
 */
export function getBackendUrl(): string {
  const configuredUrl = process.env.NEXT_PUBLIC_BACKEND_URL?.trim();
  return (configuredUrl || "http://localhost:4000").replace(/\/+$/, "");
}

/** sessionStorage key holding the email awaiting OTP verification. */
export const PENDING_EMAIL_KEY = "runbookai-pending-email";

/** Session-only draft collected before the user authenticates with Slack. */
export const PENDING_WORKSPACE_DETAILS_KEY = "runbookai-pending-workspace-details";
export const PENDING_WORKSPACE_ID_KEY = "runbookai-pending-workspace-id";

export interface PendingWorkspaceDetails {
  name: string;
  slug: string;
  organizationDetails: {
    website?: string;
    industry?: string;
    companySize?: string;
  };
}


/**
 * Resolve eligible workspaces for the authenticated user.
 * Requires a valid Supabase access token; the backend does the rest.
 */
export async function resolveWorkspaces(accessToken: string): Promise<WorkspaceResolutionResult> {
  let response: Response;
  try {
    response = await fetch(`${getBackendUrl()}/api/auth/resolve-workspaces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({}),
    });
  } catch {
    return {
      kind: "network",
      message: "Could not reach RunbookAI services. Check your connection and try again.",
    };
  }

  if (response.status === 401) {
    return { kind: "unauthorized" };
  }

  if (response.status === 403) {
    return { kind: "email_unverified" };
  }

  if (response.status === 503) {
    return {
      kind: "temporary",
      message: "Could not verify workspace membership — please try again.",
    };
  }

  if (!response.ok) {
    return {
      kind: "configuration",
      message: "Workspace configuration issue — contact administrator.",
    };
  }

  try {
    const data = (await response.json()) as {
      workspaces?: ResolvedWorkspace[];
      redirectTo?: string;
    };
    const workspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    return {
      kind: "ok",
      workspaces,
      redirectTo: data.redirectTo ?? (workspaces.length === 1 ? "/app" : "/workspace-selector"),
    };
  } catch {
    return { kind: "network", message: "Received an invalid response from RunbookAI services." };
  }
}

/**
 * Map a successful resolution to the destination route, including first-time
 * organization onboarding before Slack installation.
 */
export function routeForResolution(result: Extract<WorkspaceResolutionResult, { kind: "ok" }>): string {
  if (result.workspaces.length === 0) {
    return "/organization-details";
  }
  return result.redirectTo || (result.workspaces.length === 1 ? "/app" : "/workspace-selector");
}
