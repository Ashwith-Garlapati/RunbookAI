"use client";

import { useEffect, useState } from "react";
import { WorkspaceOnboardingShell } from "@/components/WorkspaceOnboardingShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

type WorkspaceStatus = {
  workspaceName: string;
  slackConnected: boolean;
  slackTeamId: string | null;
  slackTeamName: string | null;
  workspaceRole: "owner" | "admin" | "member" | null;
};

export default function WorkspaceReadyPage() {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceStatus | null>(null);
  const [joined, setJoined] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const id = params.get("workspaceId");
        if (!id) {
          window.location.replace("/");
          return;
        }
        setWorkspaceId(id);
        setJoined(params.get("joined") === "1");

        const supabase = getSupabaseBrowserClient();
        const { data: { session }, error: sessionError } = await supabase.auth.getSession();
        if (cancelled) return;
        if (sessionError || !session?.access_token) {
          window.location.replace("/");
          return;
        }

        const response = await fetch(`${getBackendUrl()}/api/auth/workspace-integration-status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ workspaceId: id }),
        });
        const payload = await response.json().catch(() => ({})) as Partial<WorkspaceStatus> & { message?: string };
        if (cancelled) return;
        if (response.status === 401) {
          window.location.replace("/");
          return;
        }
        if (!response.ok) {
          setError(payload.message ?? "We couldn't verify workspace access.");
          return;
        }
        setWorkspace({
          workspaceName: payload.workspaceName ?? "your workspace",
          slackConnected: Boolean(payload.slackConnected),
          slackTeamId: payload.slackTeamId ?? null,
          slackTeamName: payload.slackTeamName ?? null,
          workspaceRole: payload.workspaceRole ?? null,
        });
      } catch (loadError) {
        console.error("Workspace ready page failed to load:", loadError);
        if (!cancelled) setError("Unable to verify workspace access. Please try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, []);

  return (
    <WorkspaceOnboardingShell currentStep={5}>
      <div className="anim-enter w-full max-w-[600px] flex flex-col items-center text-center gap-gutter-lg">
        {loading ? (
          <div role="status" aria-label="Checking workspace" className="py-12">
            <span className="inline-block w-8 h-8 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : error ? (
          <div role="alert" className="w-full rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 p-4 text-left">
            <p className="font-body text-body-sm text-light-error dark:text-dark-error">{error}</p>
          </div>
        ) : (
          <>
            <div className="w-16 h-16 rounded-full bg-light-primary-container dark:bg-dark-primary-container flex items-center justify-center">
              <span className="material-symbols-outlined text-[34px] text-light-on-primary-container dark:text-dark-on-primary-container" aria-hidden="true">
                {joined ? "group_add" : "check_circle"}
              </span>
            </div>
            <span className="font-label text-label-md uppercase tracking-[0.14em] text-light-primary dark:text-dark-primary">
              {joined ? "Invitation accepted" : "Workspace setup complete"}
            </span>
            <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
              {joined ? `You're part of ${workspace?.workspaceName ?? "the workspace"}.` : `${workspace?.workspaceName ?? "Your workspace"} is ready.`}
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
              {joined
                ? "Your invitation has been accepted and your assigned workspace role is active."
                : "Your RunbookAI workspace has been created and its Slack connection is verified. You can invite teammates later whenever you're ready."}
            </p>
            {workspaceId && (\n              <a\n                href={`/app?workspaceId=${encodeURIComponent(workspaceId)}`}\n                className="inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md"\n              >\n                Open workspace dashboard\n                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_forward</span>\n              </a>\n            )}\n            {workspace?.slackConnected && workspace.slackTeamId && (
              <a
                href={`https://app.slack.com/client/${encodeURIComponent(workspace.slackTeamId)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md"
              >
                Open {workspace.slackTeamName ?? "Slack"}
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">open_in_new</span>
              </a>
            )}
            {workspaceId && (workspace?.workspaceRole === "owner" || workspace?.workspaceRole === "admin") && (
              <a
                href={`/invite-team?workspaceId=${encodeURIComponent(workspaceId)}`}
                className="font-label text-label-md text-light-primary dark:text-dark-primary underline underline-offset-2"
              >
                Manage team invitations
              </a>
            )}
          </>
        )}
      </div>
    </WorkspaceOnboardingShell>
  );
}
