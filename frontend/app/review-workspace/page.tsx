"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceOnboardingShell } from "@/components/WorkspaceOnboardingShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

type Invitation = {
  id: string;
  email: string;
  role: "admin" | "member";
  status: string;
};

export default function ReviewWorkspacePage() {
  const router = useRouter();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState("your workspace");
  const [slackTeamName, setSlackTeamName] = useState("Connected Slack workspace");
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const id = new URLSearchParams(window.location.search).get("workspaceId");
        if (!id) {
          router.replace("/organization-details");
          return;
        }
        setWorkspaceId(id);
        const supabase = getSupabaseBrowserClient();
        const { data: { session }, error: sessionError } = await supabase.auth.getSession();
        if (cancelled) return;
        if (sessionError || !session?.access_token) {
          router.replace("/");
          return;
        }

        const headers = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        };
        const [invitationResponse, slackResponse] = await Promise.all([
          fetch(`${getBackendUrl()}/api/auth/workspaces/${encodeURIComponent(id)}/invitations`, {
            method: "GET",
            headers: { Authorization: headers.Authorization },
          }),
          fetch(`${getBackendUrl()}/api/auth/workspace-integration-status`, {
            method: "POST",
            headers,
            body: JSON.stringify({ workspaceId: id }),
          }),
        ]);
        const [invitationPayload, slackPayload] = await Promise.all([
          invitationResponse.json().catch(() => ({})),
          slackResponse.json().catch(() => ({})),
        ]);
        if (cancelled) return;
        if (invitationResponse.status === 401 || slackResponse.status === 401) {
          router.replace("/");
          return;
        }
        if (!invitationResponse.ok || !slackResponse.ok) {
          setError(invitationPayload.message ?? slackPayload.message ?? "We couldn't verify the workspace setup.");
          return;
        }
        setWorkspaceName(invitationPayload.workspace?.name ?? "your workspace");
        setInvitations(invitationPayload.invitations ?? []);
        if (!slackPayload.slackConnected) {
          setError("Slack is not connected to this workspace yet. Go back and complete the Slack connection step.");
          return;
        }
        setSlackTeamName(slackPayload.slackTeamName ?? "Connected Slack workspace");
      } catch (loadError) {
        console.error("Workspace review could not be loaded:", loadError);
        if (!cancelled) setError("Unable to load the workspace review. Check your connection and try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [router]);

  return (
    <WorkspaceOnboardingShell currentStep={5}>
      <div className="anim-enter w-full max-w-[640px] flex flex-col gap-gutter-xl">
        <div className="flex md:hidden items-center justify-between gap-2 pb-gutter-sm border-b border-light-outline-variant dark:border-dark-outline-variant">
          <span className="font-label text-label-md text-light-primary dark:text-dark-primary">Step 5 of 6</span>
          <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Review workspace</span>
        </div>
        <header className="flex flex-col gap-gutter-sm">
          <span className="font-label text-label-md uppercase tracking-[0.14em] text-light-primary dark:text-dark-primary">Almost there</span>
          <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface">Review your workspace setup.</h1>
          <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">
            Confirm the workspace and Slack connection before finishing setup.
          </p>
        </header>

        {loading ? (
          <div role="status" aria-label="Loading workspace review" className="py-10 flex justify-center">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : (
          <>
            <section className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
              <div className="p-gutter-md flex items-start justify-between gap-4">
                <div>
                  <p className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">RunbookAI workspace</p>
                  <p className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">{workspaceName}</p>
                </div>
                <span className="font-label text-label-sm text-status-resolved">Created</span>
              </div>
              <div className="p-gutter-md flex items-start justify-between gap-4">
                <div>
                  <p className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Slack integration</p>
                  <p className="font-title text-body-md text-light-on-surface dark:text-dark-on-surface">{slackTeamName}</p>
                </div>
                <span className="font-label text-label-sm text-status-resolved">Connected</span>
              </div>
              <div className="p-gutter-md flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Team invitations</p>
                    <p className="font-title text-body-md text-light-on-surface dark:text-dark-on-surface">
                      {invitations.filter((item) => item.status === "pending").length} pending
                    </p>
                  </div>
                  <a
                    href={workspaceId ? `/invite-team?workspaceId=${encodeURIComponent(workspaceId)}` : "/"}
                    className="font-label text-label-sm text-light-primary dark:text-dark-primary underline underline-offset-2"
                  >
                    Manage
                  </a>
                </div>
                {invitations.length > 0 ? (
                  <ul className="flex flex-col gap-2">
                    {invitations.map((invitation) => (
                      <li key={invitation.id} className="flex items-center justify-between gap-3 text-body-sm">
                        <span className="min-w-0 truncate text-light-on-surface dark:text-dark-on-surface">{invitation.email}</span>
                        <span className="shrink-0 font-label text-label-sm capitalize text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          {invitation.role} · {invitation.status}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    No invitations sent. You can invite people later.
                  </p>
                )}
              </div>
            </section>

            {error && (
              <div role="alert" className="rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 p-3.5">
                <p className="font-body text-body-sm text-light-error dark:text-dark-error">{error}</p>
              </div>
            )}
          </>
        )}

        <footer className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-gutter-md pt-gutter-md border-t border-light-outline-variant dark:border-dark-outline-variant">
          <a
            href={workspaceId ? `/invite-team?workspaceId=${encodeURIComponent(workspaceId)}` : "/"}
            className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface"
          >
            Back to team setup
          </a>
          <button
            type="button"
            disabled={loading || Boolean(error) || !workspaceId}
            onClick={() => workspaceId && router.push(`/workspace-ready?workspaceId=${encodeURIComponent(workspaceId)}`)}
            className="inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md disabled:opacity-50"
          >
            Finish setup
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_forward</span>
          </button>
        </footer>
      </div>
    </WorkspaceOnboardingShell>
  );
}
