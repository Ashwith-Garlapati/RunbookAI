"use client";

import { useEffect, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";

export default function ConnectWorkspace() {
  const [slackTeamId, setSlackTeamId] = useState<string | null>(null);
  const [slackTeamName, setSlackTeamName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requesting, setRequesting] = useState(false);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = async () => {
      const supabase = getSupabaseBrowserClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session) {
        window.location.href = "/";
        return;
      }

      // Pull Slack workspace info from user metadata if present
      const meta = session.user.user_metadata ?? {};
      setSlackTeamId(meta["https://slack.com/team_id"] ?? null);
      setSlackTeamName(meta["https://slack.com/team_name"] ?? null);
      setLoading(false);
    };

    load();
  }, []);

  const handleRequestAccess = async () => {
    const supabase = getSupabaseBrowserClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;

    setRequesting(true);
    setError(null);

    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:3000"}/api/auth/request-access`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            slackTeamId,
          }),
        }
      );

      if (!res.ok) {
        setError("Failed to submit your request. Please try again.");
        setRequesting(false);
        return;
      }

      setRequested(true);
    } catch (err) {
      setError("An unexpected error occurred.");
    } finally {
      setRequesting(false);
    }
  };

  const handleInstallSlackApp = () => {
    // Reuse the existing Slack app installation OAuth flow served by the backend
    window.location.href = `${process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:3000"}/slack/install`;
  };

  if (loading) {
    return (
      <div className="h-screen w-full flex items-center justify-center bg-light-surface dark:bg-dark-surface">
        <span className="w-8 h-8 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="h-screen w-full flex items-center justify-center bg-light-surface dark:bg-dark-surface">
      <div className="w-full max-w-md px-6 py-12 flex flex-col gap-6 text-center">
        <div className="flex flex-col items-center gap-3">
          <span className="material-symbols-outlined text-[48px] text-light-primary dark:text-dark-primary" aria-hidden="true">
            add_business
          </span>
          <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface">
            Connect your Slack workspace
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            {slackTeamName
              ? `Your Slack workspace "${slackTeamName}" isn't connected to RunbookAI yet.`
              : "Your Slack workspace isn't connected to RunbookAI yet."}
          </p>
        </div>

        {requested && (
          <div role="status" aria-live="polite" className="flex items-start gap-2 p-3.5 rounded-md border border-light-primary/30 dark:border-dark-primary/30 bg-light-primary/5 dark:bg-dark-primary/5 text-left">
            <span className="material-symbols-outlined text-[18px] text-light-primary dark:text-dark-primary shrink-0" aria-hidden="true">
              mark_email_read
            </span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">
              Request sent. A workspace admin will review your access request.
            </span>
          </div>
        )}

        {error && (
          <div role="alert" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 text-left">
            <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0" aria-hidden="true">error</span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
          </div>
        )}

        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={handleInstallSlackApp}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-opacity disabled:opacity-70"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">install_desktop</span>
            <span className="font-label text-label-lg">Install RunbookAI for Slack</span>
          </button>

          <button
            type="button"
            onClick={handleRequestAccess}
            disabled={requesting || requested}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-colors disabled:opacity-70"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">outgoing_mail</span>
            <span className="font-label text-label-lg">
              {requested ? "Request sent" : requesting ? "Sending…" : "Ask an admin for access"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => { window.location.href = "/"; }}
            className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:underline underline-offset-4 mt-2"
          >
            Back to sign in
          </button>
        </div>

        <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
          Workspace setup requires a Slack admin to install the RunbookAI app. Once installed, your workspace will be ready.
        </p>
      </div>
    </div>
  );
}
