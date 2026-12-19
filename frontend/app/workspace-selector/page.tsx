"use client";

import { useEffect, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";

interface Workspace {
  teamId: string;
  teamName: string;
  connected: boolean;
}

export default function WorkspaceSelector() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);

  useEffect(() => {
    const loadWorkspaces = async () => {
      const supabase = getSupabaseBrowserClient();
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.access_token) {
        window.location.href = "/";
        return;
      }

      try {
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:3000"}/api/auth/resolve-workspaces`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${session.access_token}`,
            },
            body: JSON.stringify({}),
          }
        );

        if (!res.ok) {
          setError("Failed to load your workspaces. Please try again.");
          setLoading(false);
          return;
        }

        const data = await res.json();
        setWorkspaces(data.workspaces ?? []);
      } catch (err) {
        setError("An unexpected error occurred.");
      } finally {
        setLoading(false);
      }
    };

    loadWorkspaces();
  }, []);

  const handleSelectWorkspace = async (teamId: string) => {
    const supabase = getSupabaseBrowserClient();
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;

    setSelected(teamId);
    setSelecting(true);

    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:3000"}/api/auth/select-workspace`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ teamId }),
        }
      );

      if (!res.ok) {
        setError("Failed to select workspace. Please try again.");
        setSelecting(false);
        return;
      }

      const data = await res.json();
      window.location.href = data.redirectTo ?? "/app";
    } catch (err) {
      setError("An unexpected error occurred.");
      setSelecting(false);
    }
  };

  return (
    <div className="h-screen w-full flex items-center justify-center bg-light-surface dark:bg-dark-surface">
      <div className="w-full max-w-md px-6 py-12 flex flex-col gap-6">
        <header className="flex flex-col gap-2">
          <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface">
            Choose a workspace
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">
            You have access to multiple RunbookAI workspaces. Select one to continue.
          </p>
        </header>

        {loading && (
          <div className="flex items-center justify-center py-8">
            <span className="w-6 h-6 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        )}

        {error && (
          <div role="alert" className="flex items-start gap-2 p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5">
            <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error" aria-hidden="true">error</span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{error}</span>
          </div>
        )}

        {!loading && !error && workspaces.length === 0 && (
          <div className="flex flex-col items-center gap-3 py-8">
            <span className="material-symbols-outlined text-[40px] text-light-on-surface-variant dark:text-dark-on-surface-variant" aria-hidden="true">
              domain_disabled
            </span>
            <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant text-center">
              No workspaces found for your account.
            </p>
            <a href="/organization-details" className="font-label text-label-md text-light-primary dark:text-dark-primary hover:underline">
              Create your workspace
            </a>
          </div>
        )}

        {!loading && !error && workspaces.length > 0 && (
          <ul className="flex flex-col gap-2" role="listbox" aria-label="Available workspaces">
            {workspaces.map((ws) => (
              <li key={ws.teamId}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected === ws.teamId}
                  disabled={selecting}
                  onClick={() => handleSelectWorkspace(ws.teamId)}
                  className="w-full inline-flex items-center justify-between gap-3 px-4 py-3 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-left hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-colors disabled:opacity-60"
                >
                  <span className="flex flex-col gap-0.5 min-w-0">
                    <span className="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface truncate">
                      {ws.teamName || ws.teamId}
                    </span>
                    {ws.connected ? (
                      <span className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-1">
                        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">check_circle</span>
                        Connected
                      </span>
                    ) : (
                      <span className="font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-1">
                        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">pending</span>
                        Setup required
                      </span>
                    )}
                  </span>
                  <span className="material-symbols-outlined text-[20px] text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0" aria-hidden="true">
                    chevron_right
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
