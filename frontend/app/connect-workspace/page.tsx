"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceOnboardingShell } from "@/components/WorkspaceOnboardingShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import {
  getBackendUrl,
  PENDING_WORKSPACE_DETAILS_KEY,
  PENDING_WORKSPACE_ID_KEY,
  type PendingWorkspaceDetails,
} from "@/lib/workspaceResolution";

const TEAM_INVITATION_PATH = "/invite-team";

interface WorkspaceIntegrationStatus {
  workspaceId: string;
  workspaceName: string;
  slackConnected: boolean;
  slackTeamId: string | null;
  slackTeamName: string | null;
  slackAppInstalled: boolean;
  slackInstallationConflict: boolean;
}

interface SlackIdentityStatus {
  connected: boolean;
  appInstalled: boolean;
  linkedWorkspaceId: string | null;
  teamId: string;
  teamName: string | null;
}

function SlackMark() {
  return (
    <svg aria-hidden="true" height="24" viewBox="0 0 24 24" width="24">
      <path d="M5.04 15.14a2.52 2.52 0 11-2.52-2.52h2.52v2.52zm1.27 0a2.52 2.52 0 115.04 0v6.32a2.52 2.52 0 11-5.04 0v-6.32z" fill="#E01E5A" />
      <path d="M8.83 5.04a2.52 2.52 0 112.52-2.52v2.52H8.83zm0 1.27a2.52 2.52 0 110 5.04H2.52a2.52 2.52 0 110-5.04h6.31z" fill="#36C5F0" />
      <path d="M18.96 8.83a2.52 2.52 0 112.52 2.52h-2.52V8.83zm-1.27 0a2.52 2.52 0 11-5.04 0V2.52a2.52 2.52 0 115.04 0v6.31z" fill="#2EB67D" />
      <path d="M15.17 18.96a2.52 2.52 0 11-2.52 2.52v-2.52h2.52zm0-1.27a2.52 2.52 0 110-5.04h6.31a2.52 2.52 0 110 5.04h-6.31z" fill="#ECB22E" />
    </svg>
  );
}

function parseWorkspaceDraft(raw: string | null): PendingWorkspaceDetails | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingWorkspaceDetails>;
    if (
      typeof value.name !== "string" ||
      typeof value.slug !== "string" ||
      !value.organizationDetails ||
      typeof value.organizationDetails !== "object"
    ) {
      return null;
    }
    const details = value.organizationDetails;
    return {
      name: value.name,
      slug: value.slug,
      organizationDetails: {
        ...(typeof details.website === "string" ? { website: details.website } : {}),
        ...(typeof details.industry === "string" ? { industry: details.industry } : {}),
        ...(typeof details.companySize === "string" ? { companySize: details.companySize } : {}),
      },
    };
  } catch {
    return null;
  }
}

export default function ConnectWorkspacePage() {
  const router = useRouter();

  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [slackTeamName, setSlackTeamName] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
  const [needsSlackAuth, setNeedsSlackAuth] = useState(false);
  const [slackInstallationConflict, setSlackInstallationConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authenticating, setAuthenticating] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bootstrapStarted = useRef(false);

  const startSlackAuthentication = useCallback(async () => {
    if (authenticating) return;
    setAuthenticating(true);
    setError(null);

    try {
      const supabase = getSupabaseBrowserClient();
      const {
        data: { session },
        error: sessionError,
      } = await supabase.auth.getSession();

      if (sessionError) throw sessionError;

      const redirectTo = `${window.location.origin}/auth/callback?next=%2Fconnect-workspace`;
      const authApi = supabase.auth as typeof supabase.auth & {
        linkIdentity?: (credentials: {
          provider: "slack_oidc";
          options: { redirectTo: string };
        }) => Promise<{ error: { message: string } | null }>;
      };

      // If the person arrived via email OTP, link Slack to that same RunbookAI
      // account. New users sign in with Slack at this step.
      const result = session?.access_token && authApi.linkIdentity
        ? await authApi.linkIdentity({
            provider: "slack_oidc",
            options: { redirectTo },
          })
        : await supabase.auth.signInWithOAuth({
            provider: "slack_oidc",
            options: { redirectTo },
          });

      if (result.error) throw result.error;
    } catch (authError) {
      console.error("Slack authentication could not be started:", authError);
      const message = authError instanceof Error ? authError.message : "Please try again.";
      setError(`Unable to connect your Slack account. ${message}`);
      setAuthenticating(false);
    }
  }, [authenticating]);

  const startSlackInstallation = useCallback(async (token: string, id: string) => {
    if (installing) return;
    setInstalling(true);
    setError(null);

    try {
      const response = await fetch(`${getBackendUrl()}/api/auth/slack/install-launch`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ workspaceId: id }),
      });
      const payload = await response.json().catch(() => ({})) as {
        installUrl?: string;
        error?: string;
        message?: string;
      };

      if (response.status === 401) {
        setNeedsSlackAuth(true);
        setInstalling(false);
        return;
      }
      if (response.status === 409) {
        setSlackInstallationConflict(true);
        setError(payload.message ?? "This Slack workspace is already linked to another RunbookAI workspace.");
        setInstalling(false);
        return;
      }
      if (!response.ok || typeof payload.installUrl !== "string") {
        setError(payload.message ?? "Unable to start the RunbookAI Slack installation. Please try again.");
        setInstalling(false);
        return;
      }

      const installUrl = new URL(payload.installUrl);
      if (installUrl.protocol !== "https:" && installUrl.protocol !== "http:") {
        throw new Error("Invalid Slack installation URL");
      }
      window.location.assign(installUrl.toString());
    } catch (installError) {
      console.error("RunbookAI Slack installation launch failed:", installError);
      setError("Unable to reach Slack. Check your connection and try the installation again.");
      setInstalling(false);
    }
  }, [installing]);

  useEffect(() => {
    if (bootstrapStarted.current) return;
    bootstrapStarted.current = true;
    let cancelled = false;

    const bootstrap = async () => {
      setLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams(window.location.search);
        const installationFailed = params.get("slackConnection") === "failed";
        const supabase = getSupabaseBrowserClient();
        const {
          data: { session },
          error: sessionError,
        } = await supabase.auth.getSession();

        if (cancelled) return;

        if (sessionError || !session?.access_token) {
          setNeedsSlackAuth(true);
          setLoading(false);
          return;
        }

        const token = session.access_token;
        setAccessToken(token);

        // Verify the Slack identity from Supabase on the backend. Do not trust
        // a team ID, email, or user ID supplied by the browser.
        const identityResponse = await fetch(`${getBackendUrl()}/api/auth/workspace-status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
        const identity = await identityResponse.json().catch(() => ({})) as
          Partial<SlackIdentityStatus> & { error?: string; message?: string };

        if (cancelled) return;

        if (identityResponse.status === 401) {
          setNeedsSlackAuth(true);
          setLoading(false);
          return;
        }
        if (identityResponse.status === 400 && identity.error === "slack_identity_missing") {
          setNeedsSlackAuth(true);
          setLoading(false);
          return;
        }
        if (!identityResponse.ok || typeof identity.teamId !== "string") {
          setError(identity.message ?? "We couldn't verify your Slack account. Please try again.");
          setLoading(false);
          return;
        }

        setSlackTeamName(identity.teamName ?? null);

        // Reuse the pending workspace ID after OAuth redirects/reloads. If the
        // verified Slack team is already linked, it must match this exact draft.
        const requestedWorkspaceId = params.get("workspaceId");
        let id = requestedWorkspaceId;
        if (!id) {
          try {
            id = sessionStorage.getItem(PENDING_WORKSPACE_ID_KEY);
          } catch {
            id = null;
          }
        }

        if (identity.linkedWorkspaceId && identity.linkedWorkspaceId !== id) {
          setSlackInstallationConflict(true);
          setError("This Slack workspace is already connected to a RunbookAI workspace. Sign in to that workspace or contact its Owner.");
          setLoading(false);
          return;
        }

        if (!id) {
          const draft = parseWorkspaceDraft(sessionStorage.getItem(PENDING_WORKSPACE_DETAILS_KEY));
          if (!draft) {
            router.replace("/organization-details");
            return;
          }

          const createResponse = await fetch(`${getBackendUrl()}/api/auth/create-workspace`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(draft),
          });
          const createPayload = await createResponse.json().catch(() => ({})) as {
            workspace?: { id?: string; name?: string; slug?: string };
            error?: string;
            message?: string;
          };

          if (cancelled) return;

          if (createResponse.status === 401) {
            setNeedsSlackAuth(true);
            setLoading(false);
            return;
          }
          if (createResponse.status === 409) {
            setError("That workspace URL is already in use. Go back and choose a different URL.");
            setLoading(false);
            return;
          }
          if (!createResponse.ok || typeof createPayload.workspace?.id !== "string") {
            setError(createPayload.message ?? "We couldn't create your workspace. Please try again.");
            setLoading(false);
            return;
          }

          id = createPayload.workspace.id;
          sessionStorage.setItem(PENDING_WORKSPACE_ID_KEY, id);
          sessionStorage.removeItem(PENDING_WORKSPACE_DETAILS_KEY);
        }

        if (cancelled) return;
        setWorkspaceId(id);

        const statusResponse = await fetch(`${getBackendUrl()}/api/auth/workspace-integration-status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ workspaceId: id }),
        });
        const statusPayload = await statusResponse.json().catch(() => ({})) as
          Partial<WorkspaceIntegrationStatus> & { error?: string; message?: string };

        if (cancelled) return;

        if (statusResponse.status === 401) {
          setNeedsSlackAuth(true);
          setLoading(false);
          return;
        }
        if (!statusResponse.ok) {
          setError(statusPayload.message ?? "We couldn't verify your RunbookAI workspace. Please try again.");
          setLoading(false);
          return;
        }

        setWorkspaceName(statusPayload.workspaceName ?? "your RunbookAI workspace");
        setSlackTeamName(statusPayload.slackTeamName ?? identity.teamName ?? null);

        if (statusPayload.slackInstallationConflict) {
          setSlackInstallationConflict(true);
          setError("This Slack workspace is already linked to a different RunbookAI workspace.");
          setLoading(false);
          return;
        }

        const confirmSlackMembership = async () => {
          const resolutionResponse = await fetch(`${getBackendUrl()}/api/auth/resolve-workspaces`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({}),
          });
          const resolutionPayload = await resolutionResponse.json().catch(() => ({})) as {
            workspaces?: Array<{ teamId: string; teamName: string; connected: boolean }>;
            message?: string;
          };
          if (
            !resolutionResponse.ok ||
            !resolutionPayload.workspaces?.some((workspace) => workspace.teamId === identity.teamId)
          ) {
            throw new Error(
              resolutionPayload.message ??
              "Slack is connected, but RunbookAI could not verify your Slack workspace membership.",
            );
          }
        };

        if (statusPayload.slackConnected) {
          await confirmSlackMembership();
          if (cancelled) return;
          setSlackConnected(true);
          setLoading(false);
          return;
        }

        if (statusPayload.slackAppInstalled) {
          // The app exists in this Slack team already but has no RunbookAI
          // workspace link. Claim that existing installation without asking
          // the user to approve the same app again.
          const linkResponse = await fetch(`${getBackendUrl()}/api/auth/slack/link-existing-installation`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ workspaceId: id }),
          });
          const linkPayload = await linkResponse.json().catch(() => ({})) as {
            error?: string;
            message?: string;
          };

          if (cancelled) return;

          if (!linkResponse.ok) {
            if (linkResponse.status === 409) setSlackInstallationConflict(true);
            setError(linkPayload.message ?? "We couldn't link the existing Slack installation.");
            setLoading(false);
            return;
          }

          await confirmSlackMembership();
          if (cancelled) return;
          setSlackConnected(true);
          setSlackTeamName(statusPayload.slackTeamName ?? identity.teamName ?? null);
          setLoading(false);
          return;
        }

        // The app is not installed in the verified Slack team. Automatically
        // launch the scoped bot-install OAuth from this step (never from /).
        if (installationFailed) {
          setError("Slack installation did not complete. Check your Slack permissions, then retry.");
          setLoading(false);
          return;
        }

        setLoading(false);
        await startSlackInstallation(token, id);
      } catch (loadError) {
        console.error("Slack connection step failed:", loadError);
        if (!cancelled) {
          setError("Unable to verify or connect Slack. Check your connection and try again.");
          setLoading(false);
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [router, startSlackInstallation]);

  const continueToTeamInvitations = useCallback(() => {
    if (!workspaceId || !slackConnected || loading || installing) return;
    router.push(`${TEAM_INVITATION_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`);
  }, [installing, loading, router, slackConnected, workspaceId]);

  return (
    <WorkspaceOnboardingShell currentStep={2}>
      <div className="anim-enter w-full max-w-[600px] flex flex-col gap-gutter-xl">
        <div className="flex md:hidden items-center justify-between gap-2 pb-gutter-sm border-b border-light-outline-variant dark:border-dark-outline-variant">
          <span className="font-label text-label-md text-light-primary dark:text-dark-primary">Step 2 of 5</span>
          <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Connect Slack</span>
        </div>

        <div className="flex flex-col gap-gutter-sm">
          <div className="inline-flex items-center gap-2.5">
            <SlackMark />
            <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">
              Required Integration
            </span>
          </div>
          <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
            Connect RunbookAI to Slack.
          </h1>
          <p className="font-body text-body-md sm:text-body-lg text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            First, confirm the Slack account and workspace you want to use. We check whether RunbookAI is already installed there. If it is not, we'll take you directly to Slack to install it.
          </p>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10" role="status" aria-label="Checking Slack connection">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
            <span className="ml-3 font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
              Verifying your Slack workspace…
            </span>
          </div>
        ) : (
          <>
            {needsSlackAuth && (
              <div className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container p-gutter-lg flex flex-col gap-gutter-md">
                <div className="flex items-start gap-3">
                  <SlackMark />
                  <div className="flex-1">
                    <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Sign in with Slack</h2>
                    <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      Slack authorization starts here, after you've entered your organization details.
                    </p>
                  </div>
                </div>
                <button
                  id="connect-slack-account-btn"
                  type="button"
                  onClick={startSlackAuthentication}
                  disabled={authenticating}
                  className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-60"
                >
                  {authenticating && <span className="w-4 h-4 rounded-full border-2 border-current border-t-transparent anim-spin" aria-hidden="true" />}
                  <span className="font-label text-label-lg">{authenticating ? "Opening Slack…" : "Continue with Slack"}</span>
                </button>
              </div>
            )}

            {slackTeamName && !needsSlackAuth && (
              <div role="status" className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container p-3.5">
                <p className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">
                  Signed in to <strong>{slackTeamName}</strong>. Checking the RunbookAI installation for this workspace.
                </p>
              </div>
            )}

            {slackInstallationConflict && (
              <div role="alert" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">
                  {error ?? "This Slack workspace is already linked to a different RunbookAI workspace."}
                </span>
              </div>
            )}

            {error && !slackInstallationConflict && (
              <div role="alert" aria-live="polite" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
              </div>
            )}

            {installing && (
              <div role="status" className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container p-3.5">
                <p className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">
                  RunbookAI is not installed yet. Redirecting you to Slack to approve the app…
                </p>
              </div>
            )}

            {slackConnected && (
              <div role="status" aria-label="Slack connection status" aria-live="polite" className="flex flex-col gap-2 p-3.5 rounded-md border border-status-resolved/30 bg-light-surface-container-low dark:bg-dark-surface-container">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-status-resolved" aria-hidden="true">check_circle</span>
                  <span className="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface">Slack connected</span>
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {slackTeamName
                    ? `RunbookAI is connected to ${slackTeamName}.`
                    : "RunbookAI is connected to your Slack workspace."}
                  {workspaceName ? ` ${workspaceName} is ready for team invitations.` : ""}
                </p>
              </div>
            )}

            {!needsSlackAuth && !slackConnected && !slackInstallationConflict && error && accessToken && workspaceId && (
              <button
                id="retry-slack-install-btn"
                type="button"
                onClick={() => void startSlackInstallation(accessToken, workspaceId)}
                disabled={installing}
                className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-60"
              >
                <span className="font-label text-label-lg">{installing ? "Opening Slack…" : "Retry Slack installation"}</span>
              </button>
            )}

            <div className="flex items-center justify-between gap-gutter-md pt-gutter-sm border-t border-light-outline-variant dark:border-dark-outline-variant">
              <a
                className="inline-flex items-center justify-center gap-1.5 px-gutter-md py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container transition-colors duration-state-change"
                href="/organization-details"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_back</span>
                <span className="font-label text-label-lg">Back to organization details</span>
              </a>
              <button
                type="button"
                onClick={continueToTeamInvitations}
                disabled={!slackConnected || !workspaceId || loading || installing}
                className="inline-flex items-center justify-center gap-1.5 px-gutter-md py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <span className="font-label text-label-lg">Continue to invite your team</span>
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_forward</span>
              </button>
            </div>
          </>
        )}
      </div>
    </WorkspaceOnboardingShell>
  );
}
