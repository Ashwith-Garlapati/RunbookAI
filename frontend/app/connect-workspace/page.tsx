"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceOnboardingShell } from "@/components/WorkspaceOnboardingShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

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

export default function ConnectWorkspacePage() {
  const router = useRouter();

  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [slackTeamName, setSlackTeamName] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackAppInstalled, setSlackAppInstalled] = useState(false);
  const [slackInstallationConflict, setSlackInstallationConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const loadWorkspaceConnection = async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const requestedWorkspaceId = params.get("workspaceId");

        if (!requestedWorkspaceId) {
          router.replace("/organization-details");
          return;
        }

        const supabase = getSupabaseBrowserClient();
        const {
          data: { session },
          error: sessionError,
        } = await supabase.auth.getSession();

        if (cancelled) return;

        if (sessionError || !session?.access_token) {
          router.replace("/");
          return;
        }

        setAccessToken(session.access_token);
        setWorkspaceId(requestedWorkspaceId);

        const response = await fetch(
          `${getBackendUrl()}/api/auth/workspace-integration-status`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${session.access_token}`,
            },
            body: JSON.stringify({ workspaceId: requestedWorkspaceId }),
          },
        );

        const payload = (await response.json().catch(() => ({}))) as
          Partial<WorkspaceIntegrationStatus> & { message?: string };

        if (cancelled) return;

        if (response.status === 401) {
          router.replace("/");
          return;
        }

        if (!response.ok) {
          setError(payload.message ?? "We couldn't verify your workspace. Please return to setup and try again.");
          return;
        }

        setWorkspaceName(payload.workspaceName ?? "your RunbookAI workspace");
        setSlackConnected(Boolean(payload.slackConnected));
        setSlackTeamName(payload.slackTeamName ?? null);
        setSlackAppInstalled(Boolean(payload.slackAppInstalled));
        setSlackInstallationConflict(Boolean(payload.slackInstallationConflict));

        if (params.get("slackConnection") === "failed" && !payload.slackConnected) {
          setError("Slack installation did not complete. Check that you have permission to install apps in Slack, then try again.");
        }
      } catch (loadError) {
        console.error("Workspace Slack connection status failed:", loadError);
        if (!cancelled) setError("Unable to reach RunbookAI. Check your connection and try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadWorkspaceConnection();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const continueToTeamInvitations = useCallback(() => {
    if (!workspaceId || !slackConnected || loading || installing) return;
    router.push(`${TEAM_INVITATION_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`);
  }, [installing, loading, router, slackConnected, workspaceId]);

  const handleInstallSlack = useCallback(async () => {
    if (!accessToken || !workspaceId || installing || slackConnected) return;

    setInstalling(true);
    setError(null);

    try {
      const response = await fetch(
        `${getBackendUrl()}/api/auth/slack/install-launch`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ workspaceId }),
        },
      );

      const payload = (await response.json().catch(() => ({}))) as {
        installUrl?: string;
        message?: string;
        error?: string;
      };

      if (response.status === 401) {
        router.replace("/");
        return;
      }

      if (response.status === 409 && payload.error === "slack_team_already_linked") {
        setSlackInstallationConflict(true);
        setError(payload.message ?? "This Slack workspace is already linked to another RunbookAI workspace.");
        setInstalling(false);
        return;
      }

      if (response.status === 409 && payload.error === "slack_already_linked") {
        window.location.reload();
        return;
      }

      if (!response.ok || typeof payload.installUrl !== "string") {
        setError(payload.message ?? "Unable to start Slack installation. Please try again.");
        setInstalling(false);
        return;
      }

      const installUrl = new URL(payload.installUrl);
      if (installUrl.protocol !== "https:" && installUrl.protocol !== "http:") {
        throw new Error("Invalid Slack installation URL");
      }

      window.location.assign(installUrl.toString());
    } catch (installError) {
      console.error("Slack installation launch failed:", installError);
      setError("Unable to start Slack installation. Check your connection and try again.");
      setInstalling(false);
    }
  }, [accessToken, installing, router, slackConnected, workspaceId]);

  return (
    <WorkspaceOnboardingShell currentStep={3}>
      <div className="anim-enter w-full max-w-[600px] flex flex-col gap-gutter-xl">
        <div className="flex md:hidden items-center justify-between gap-2 pb-gutter-sm border-b border-light-outline-variant dark:border-dark-outline-variant">
          <span className="font-label text-label-md text-light-primary dark:text-dark-primary">Step 3 of 6</span>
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
            Bring incident response into Slack.
          </h1>
          <p className="font-body text-body-md sm:text-body-lg text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            Connect the Slack workspace your team uses for incident response to {workspaceName ?? "your RunbookAI workspace"}. When you signed in with Slack, we'll use that same workspace here. RunbookAI will request the permissions it needs to create incident channels, sync timeline updates, and surface investigation context.
          </p>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10" role="status" aria-label="Checking Slack connection">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : (
          <>
            {!slackConnected && !slackInstallationConflict && (
              <div
                role="note"
                className="flex items-start gap-gutter-sm p-3.5 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-light-primary dark:text-dark-primary shrink-0 mt-0.5">info</span>
                <span className="font-body text-body-sm flex-1">
                  {slackTeamName
                    ? slackAppInstalled
                      ? `RunbookAI is already installed in ${slackTeamName}.`
                      : `You're signed in to ${slackTeamName}.`
                    : "Choose the Slack workspace where you want to install RunbookAI."}
                  {" "}Slack app installation is required before you can continue. If your organization restricts app installations, a Slack administrator must approve RunbookAI.
                  {slackAppInstalled
                    ? " RunbookAI is already installed there; reconnect to associate that installation with this RunbookAI workspace."
                    : slackTeamName
                      ? ` Continue to Slack to install RunbookAI in ${slackTeamName}.`
                      : " RunbookAI is not yet installed there. Continue to Slack to approve the app."}
                </span>
              </div>
            )}

            {slackInstallationConflict && (
              <div role="alert" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">
                  This Slack workspace is already linked to a different RunbookAI workspace. Sign in to that RunbookAI workspace or ask its Owner to resolve the existing connection before continuing.
                </span>
              </div>
            )}

            <div className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low overflow-hidden">
              <div className="flex items-center justify-between px-gutter-md py-2.5 border-b border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container">
                <span className="font-title text-body-md font-semibold text-light-on-surface dark:text-dark-on-surface truncate">
                  # inc-482-checkout-latency
                </span>
                <span className="font-label text-label-md px-2 py-0.5 rounded bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container shrink-0">
                  SEV-2
                </span>
              </div>
              <div className="p-gutter-md flex flex-col gap-gutter-md">
                <div className="flex items-start gap-3">
                  <div className="w-8 h-8 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary flex items-center justify-center shrink-0 font-headline text-label-md">
                    RB
                  </div>
                  <div className="flex-1 min-w-0 flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface">RunbookAI</span>
                      <span className="font-label text-label-md px-1.5 py-0.5 rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant">APP</span>
                      <span className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">14:02</span>
                    </div>
                    <p className="font-body text-body-md text-light-on-surface dark:text-dark-on-surface">
                      <strong>Checkout API p99 Latency Elevated</strong> — investigation channel opened.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-sm p-3 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container">
                      <div className="flex flex-col gap-0.5">
                        <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Incident Commander</span>
                        <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">Maya Lin</span>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Assigned Responders</span>
                        <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">Devon Patel, Sam Rivera</span>
                      </div>
                    </div>
                    <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      Latest update (14:06): Correlated connection pool saturation on <code className="font-mono">pg-primary</code> following deploy <code className="font-mono">sha:9f3a2c</code>.
                    </p>
                  </div>
                </div>
              </div>
            </div>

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
                  {workspaceName ? ` ${workspaceName} is ready for team role setup.` : ""}
                </p>
              </div>
            )}

            {error && (
              <div role="alert" aria-live="polite" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0" aria-hidden="true">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-gutter-sm">
              {!slackConnected && !slackInstallationConflict && (
                <button
                  id="connect-slack-btn"
                  type="button"
                  onClick={handleInstallSlack}
                  disabled={installing || !accessToken || !workspaceId}
                  className="w-full inline-flex flex-1 items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-opacity duration-state-change disabled:opacity-60"
                >
                  {installing && <span className="w-4 h-4 rounded-full border-2 border-light-on-primary dark:border-dark-on-primary border-t-transparent anim-spin" aria-hidden="true" />}
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{installing ? "hourglass_top" : "link"}</span>
                  <span className="font-label text-label-lg">
                    {installing
                      ? "Opening Slack…"
                      : slackAppInstalled
                        ? "Connect existing Slack workspace"
                        : slackTeamName
                          ? `Install RunbookAI in ${slackTeamName}`
                          : "Connect Slack"}
                  </span>
                </button>
              )}
              {slackConnected && (
                <div className="w-full inline-flex flex-1 items-center justify-center gap-2 px-gutter-lg py-2.5 rounded border border-status-resolved/30 bg-light-surface-container-low dark:bg-dark-surface-container">
                  <span className="material-symbols-outlined text-[18px] text-status-resolved" aria-hidden="true">check_circle</span>
                  <span className="font-label text-label-lg">Slack connected</span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-gutter-md pt-gutter-sm border-t border-light-outline-variant dark:border-dark-outline-variant">
              <a
                className="inline-flex items-center justify-center gap-1.5 px-gutter-md py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container transition-colors duration-state-change"
                href="/organization-details"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_back</span>
                <span className="font-label text-label-lg">Back</span>
              </a>
              <div className="flex flex-col items-end gap-1">
                <button
                  type="button"
                  onClick={continueToTeamInvitations}
                  disabled={!slackConnected || slackInstallationConflict || !workspaceId || loading || installing}
                  className="inline-flex items-center justify-center gap-1.5 px-gutter-md py-2.5 rounded text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container transition-colors duration-state-change disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  <span className="font-label text-label-lg">Continue to team roles</span>
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_forward</span>
                </button>
                {!slackConnected && (
                  <span className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    Connect Slack to unlock the next step.
                  </span>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </WorkspaceOnboardingShell>
  );
}
