"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AuthShell, useAuthTheme } from "@/components/AuthShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

const TEAM_INVITATION_PATH = "/invite-team";

interface WorkspaceIntegrationStatus {
  workspaceId: string;
  workspaceName: string;
  slackConnected: boolean;
  slackTeamName: string | null;
}

export default function ConnectWorkspacePage() {
  const router = useRouter();
  const { mounted, theme, toggleTheme } = useAuthTheme();

  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [slackTeamName, setSlackTeamName] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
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
    if (!workspaceId) return;
    router.push(`${TEAM_INVITATION_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`);
  }, [router, workspaceId]);

  const handleInstallSlack = useCallback(async () => {
    if (!accessToken || !workspaceId || installing) return;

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
      };

      if (response.status === 401) {
        router.replace("/");
        return;
      }

      if (response.status === 409) {
        // Another tab may have completed the installation. Reload server state
        // rather than trusting the response body to claim that Slack is linked.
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
  }, [accessToken, installing, router, workspaceId]);

  if (!mounted) return null;

  return (
    <AuthShell theme={theme} onToggleTheme={toggleTheme}>
      <div className="w-full max-w-[448px] mx-auto flex-1 flex flex-col justify-center py-gutter-md gap-gutter-lg overflow-y-auto overflow-x-hidden pr-2">
        <div className="flex flex-col gap-gutter-sm">
          <div className="flex items-center gap-2">
            <span className="font-label text-label-sm tracking-[0.14em] uppercase text-light-primary dark:text-dark-primary">
              Workspace setup
            </span>
            <span className="h-px flex-1 bg-light-outline-variant dark:bg-dark-outline-variant" />
            <span className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
              03 / 06
            </span>
          </div>

          <div className="h-1.5 rounded-full overflow-hidden bg-light-surface-container-high dark:bg-dark-surface-container-high">
            <div className="h-full w-1/2 rounded-full bg-light-primary dark:bg-dark-primary" />
          </div>

          <header className="flex flex-col gap-2 pt-2">
            <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
              Connect Slack (optional)
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
              Connect Slack to {workspaceName ?? "your RunbookAI workspace"} so RunbookAI can receive incident signals and coordinate incident response. You can also skip this step and connect Slack later from Workspace Integrations.
            </p>
          </header>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-10" role="status" aria-label="Checking Slack connection">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : (
          <div className="flex flex-col gap-gutter-md">
            {slackConnected ? (
              <div role="status" aria-live="polite" className="flex flex-col gap-3 p-4 rounded-md border border-light-primary/30 dark:border-dark-primary/30 bg-light-primary/5 dark:bg-dark-primary/5">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[20px] text-light-primary dark:text-dark-primary" aria-hidden="true">check_circle</span>
                  <span className="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface">Slack connected</span>
                </div>
                <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {slackTeamName ? `RunbookAI is now connected to ${slackTeamName}.` : "RunbookAI is now connected to your Slack workspace."}
                </p>
                <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Your workspace connection is saved. Continue to invite teammates and assign their RunbookAI roles.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-3 p-4 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low text-left">
                  <span className="material-symbols-outlined text-[22px] text-light-primary dark:text-dark-primary shrink-0" aria-hidden="true">admin_panel_settings</span>
                  <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    Your Slack workspace may require an administrator to approve app installation. If Slack blocks you, ask a Slack admin to approve RunbookAI. Only a RunbookAI workspace Owner or Admin can start this connection. This step is optional; you can connect Slack later.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleInstallSlack}
                  disabled={installing || !accessToken || !workspaceId}
                  className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-3 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary disabled:opacity-60 transition-opacity"
                >
                  {installing && (
                    <span className="w-4 h-4 rounded-full border-2 border-light-on-primary dark:border-dark-on-primary border-t-transparent anim-spin" aria-hidden="true" />
                  )}
                  <span className="font-label text-label-lg">
                    {installing ? "Opening Slack…" : "Install RunbookAI for Slack"}
                  </span>
                  {!installing && <span className="material-symbols-outlined text-[18px]" aria-hidden="true">open_in_new</span>}
                </button>
              </>
            )}

            {error && (
              <div role="alert" aria-live="polite" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
                <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0" aria-hidden="true">error</span>
                <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
              </div>
            )}

            {slackConnected ? (
              <button
                type="button"
                onClick={continueToTeamInvitations}
                disabled={!workspaceId}
                className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-3 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary disabled:opacity-60 transition-opacity"
              >
                <span className="font-label text-label-lg">Continue to invite teammates</span>
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_forward</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={continueToTeamInvitations}
                disabled={!workspaceId || installing}
                className="w-full inline-flex items-center justify-center gap-2 px-gutter-lg py-3 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container disabled:opacity-60 transition-colors"
              >
                <span className="font-label text-label-lg">Skip Slack for now</span>
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_forward</span>
              </button>
            )}
          </div>
        )}
      </div>
    </AuthShell>
  );
}
