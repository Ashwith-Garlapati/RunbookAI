"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

type Invitation = {
  id: string;
  email: string;
  role: "admin" | "member";
  status: "pending" | "accepted" | "expired" | "revoked";
};

type WorkspaceStatus = {
  workspaceName?: string;
  workspaceRole?: "owner" | "admin" | "member" | null;
  slackConnected?: boolean;
  slackTeamName?: string | null;
};

const navGroups = [
  {
    title: "WORKSPACE",
    links: [
      { label: "Home", icon: "home", href: "/app" },
      { label: "Incidents", icon: "crisis_alert", href: "/incidents" },
      { label: "Investigations", icon: "troubleshoot", href: "/investigations" },
      { label: "Members", icon: "group", href: "/members" },
    ],
  },
  {
    title: "MANAGEMENT",
    links: [
      { label: "Integrations", icon: "extension", href: "/integrations" },
      { label: "Teams", icon: "workspaces", href: "/teams" },
      { label: "Workflows", icon: "account_tree", href: "/workflows" },
    ],
  },
  {
    title: "ADMINISTRATION",
    links: [
      { label: "Workspace Settings", icon: "settings", href: "/settings" },
      { label: "Roles & Permissions", icon: "admin_panel_settings", href: "/roles" },
      { label: "Audit Logs", icon: "history", href: "/audit" },
    ],
  },
];

function initials(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : value.slice(0, 2)).toUpperCase() || "W";
}

function Symbol({ children, className = "" }: { children: string; className?: string }) {
  return <span aria-hidden="true" className={`material-symbols-outlined ${className}`}>{children}</span>;
}

function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low ${className}`}>{children}</section>;
}

export default function WorkspaceDashboardPage() {
  const router = useRouter();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState("Your workspace");
  const [workspaceRole, setWorkspaceRole] = useState<"owner" | "admin" | "member">("member");
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackTeamName, setSlackTeamName] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dark, setDark] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    const sync = () => setDark(document.documentElement.classList.contains("dark"));
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        let id = params.get("workspaceId");
        if (!id) {
          try { id = sessionStorage.getItem("runbookai-pending-workspace-id"); } catch { id = null; }
        }
        if (!id) {
          router.replace("/workspace-selector");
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
        setEmail(session.user.email ?? "");

        const headers = { Authorization: `Bearer ${session.access_token}` };
        const [statusResponse, invitationsResponse] = await Promise.all([
          fetch(`${getBackendUrl()}/api/auth/workspace-integration-status`, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId: id }),
          }),
          fetch(`${getBackendUrl()}/api/auth/workspaces/${encodeURIComponent(id)}/invitations`, {
            method: "GET",
            headers,
          }),
        ]);

        const status = await statusResponse.json().catch(() => ({})) as WorkspaceStatus & { message?: string };
        const invitationData = await invitationsResponse.json().catch(() => ({})) as {
          workspace?: { name?: string };
          invitations?: Invitation[];
          message?: string;
        };
        if (cancelled) return;

        if (statusResponse.status === 401 || invitationsResponse.status === 401) {
          router.replace("/");
          return;
        }
        if (!statusResponse.ok) throw new Error(status.message ?? "Could not verify this workspace.");
        if (!invitationsResponse.ok) throw new Error(invitationData.message ?? "Could not load workspace members.");

        setWorkspaceName(status.workspaceName ?? invitationData.workspace?.name ?? "Your workspace");
        setWorkspaceRole(status.workspaceRole ?? "member");
        setSlackConnected(Boolean(status.slackConnected));
        setSlackTeamName(status.slackTeamName ?? null);
        setInvitations(invitationData.invitations ?? []);
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Could not load your workspace.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [router]);

  const pendingInvitations = useMemo(
    () => invitations.filter((item) => item.status === "pending"),
    [invitations],
  );
  const activeMembers = useMemo(
    () => 1 + invitations.filter((item) => item.status === "accepted").length,
    [invitations],
  );

  const toggleTheme = () => {
    const nextDark = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", nextDark);
    try { localStorage.setItem("runbookai-theme", nextDark ? "dark" : "light"); } catch {}
    setDark(nextDark);
  };

  const goToInvites = () => {
    if (workspaceId && (workspaceRole === "owner" || workspaceRole === "admin")) {
      router.push(`/invite-team?workspaceId=${encodeURIComponent(workspaceId)}`);
    }
  };

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-light-background dark:bg-dark-background">
        <div role="status" className="flex items-center gap-3 text-light-on-surface-variant dark:text-dark-on-surface-variant">
          <span className="w-6 h-6 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" />
          <span className="font-body text-body-sm">Loading your workspace…</span>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-light-background dark:bg-dark-background text-light-on-background dark:text-dark-on-background">
      <aside className="w-full lg:w-64 shrink-0 border-b lg:border-b-0 lg:border-r border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low flex flex-col justify-between">
        <div className="p-gutter-md flex flex-col gap-gutter-lg">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary flex items-center justify-center font-headline text-label-md shrink-0">{initials(workspaceName)}</div>
              <div className="min-w-0 flex flex-col">
                <span className="font-label text-label-lg text-light-on-surface dark:text-dark-on-surface truncate">{workspaceName}</span>
                <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">RunbookAI workspace</span>
              </div>
            </div>
            <button type="button" aria-label="Toggle navigation menu" onClick={() => setMobileNavOpen((value) => !value)} className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded border border-light-outline-variant dark:border-dark-outline-variant">
              <Symbol>menu</Symbol>
            </button>
          </div>

          <nav aria-label="Workspace navigation" className={`${mobileNavOpen ? "flex" : "hidden"} lg:flex flex-col gap-gutter-lg`}>
            {navGroups.map((group) => (
              <div key={group.title} className="flex flex-col gap-1">
                <span className="font-label text-label-md tracking-wider text-light-on-surface-variant dark:text-dark-on-surface-variant px-2.5 pb-1">{group.title}</span>
                {group.links.map((link, index) => (
                  <a key={link.href} href={link.href} aria-current={group.title === "WORKSPACE" && index === 0 ? "page" : undefined}
                    className={`flex items-center gap-2.5 px-2.5 py-2 rounded transition-colors ${group.title === "WORKSPACE" && index === 0 ? "bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container" : "text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container dark:hover:bg-dark-surface-container hover:text-light-on-surface dark:hover:text-dark-on-surface"}`}>
                    <Symbol className="text-[18px]">{link.icon}</Symbol>
                    <span className="font-label text-label-lg">{link.label}</span>
                  </a>
                ))}
              </div>
            ))}
          </nav>
        </div>
        <div className="hidden lg:flex items-center gap-2.5 p-gutter-md border-t border-light-outline-variant dark:border-dark-outline-variant">
          <div className="w-8 h-8 rounded-full bg-light-surface-container-highest dark:bg-dark-surface-container-highest flex items-center justify-center font-label text-label-md">{initials(email || "Me")}</div>
          <div className="min-w-0 flex flex-col">
            <span className="font-body text-body-sm font-medium text-light-on-surface dark:text-dark-on-surface truncate">{email || "Workspace member"}</span>
            <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant capitalize">{workspaceRole}</span>
          </div>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className="border-b border-light-outline-variant dark:border-dark-outline-variant bg-light-surface dark:bg-dark-surface px-gutter-lg py-gutter-md sm:px-gutter-xl flex flex-wrap items-center justify-between gap-gutter-md">
          <div className="flex flex-col">
            <h1 className="font-headline text-headline-md text-light-on-surface dark:text-dark-on-surface">Welcome to {workspaceName}</h1>
            <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Your operational overview</p>
          </div>
          <div className="flex items-center gap-gutter-sm">
            <button type="button" onClick={toggleTheme} aria-label={dark ? "Switch to light theme" : "Switch to dark theme"} className="inline-flex items-center justify-center gap-2 px-3 py-2 rounded-full border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant">
              <Symbol className="text-[18px]">{dark ? "light_mode" : "dark_mode"}</Symbol><span className="font-label text-label-md">{dark ? "Light" : "Dark"}</span>
            </button>
            <button type="button" onClick={() => router.push("/incidents/new")} className="inline-flex items-center justify-center gap-2 px-gutter-md py-2 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary">
              <Symbol className="text-[18px]">add_alert</Symbol><span className="font-label text-label-lg">Declare Incident</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-gutter-lg sm:p-gutter-xl flex flex-col gap-gutter-lg max-w-6xl w-full">
          {error && <div role="alert" className="rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 p-3.5 font-body text-body-sm text-light-error dark:text-dark-error">{error}</div>}

          <section aria-label="Workspace summary metrics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-md">
            {[
              { label: "Active Incidents", value: "—", detail: "Incident feed not connected yet" },
              { label: "Median Time to Resolve", value: "—", detail: "Calculated from resolved incidents" },
              { label: "Workspace Members", value: String(activeMembers), detail: `1 owner · ${pendingInvitations.length} pending invites` },
              { label: "Slack Integration", value: slackConnected ? "Connected" : "Not configured", detail: slackTeamName ?? "Connect in Integrations" },
            ].map((metric) => (
              <div key={metric.label} className="p-gutter-md rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">{metric.label}</span>
                <span className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface tabular-nums">{metric.value}</span>
                <span className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">{metric.detail}</span>
              </div>
            ))}
          </section>

          <div className="grid grid-cols-1 xl:grid-cols-[2fr_1fr] gap-gutter-lg">
            <div className="flex flex-col gap-gutter-lg">
              <Panel className="overflow-hidden">
                <div className="px-gutter-md py-3 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between">
                  <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Active Incidents</h2>
                  <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Live feed</span>
                </div>
                <div className="p-gutter-lg">
                  <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Incident data will appear here when incidents are declared in your workspace.</p>
                </div>
              </Panel>

              <Panel className="overflow-hidden">
                <div className="px-gutter-md py-3 border-b border-light-outline-variant dark:border-dark-outline-variant">
                  <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Recent Activity</h2>
                </div>
                <div className="p-gutter-md">
                  <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Workspace activity will appear here as your team starts using RunbookAI.</p>
                </div>
              </Panel>
            </div>

            <div className="flex flex-col gap-gutter-lg">
              <Panel className="p-gutter-md flex flex-col gap-gutter-md">
                <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Incidents by Severity</h2>
                {["SEV-1 (Critical)", "SEV-2 (High)", "SEV-3 (Medium)", "SEV-4 (Low)"].map((severity) => (
                  <div key={severity} className="flex items-center justify-between">
                    <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{severity}</span>
                    <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">—</span>
                  </div>
                ))}
                <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">Severity metrics appear after the first incident.</p>
              </Panel>

              <Panel className="p-gutter-md flex flex-col gap-gutter-md">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Members &amp; Invitations</h2>
                  {(workspaceRole === "owner" || workspaceRole === "admin") && (
                    <button type="button" onClick={goToInvites} className="font-label text-label-sm text-light-primary dark:text-dark-primary">Manage</button>
                  )}
                </div>
                <ul className="flex flex-col gap-2.5">
                  {email && <li className="flex items-center justify-between gap-2"><span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface truncate">{email}</span><span className="font-label text-label-md px-2 py-0.5 rounded bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container shrink-0">{workspaceRole.toUpperCase()}</span></li>}
                  {invitations.filter((item) => item.status === "pending" || item.status === "accepted").map((invitation) => (
                    <li key={invitation.id} className="flex items-center justify-between gap-2">
                      <span className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">{invitation.email}</span>
                      <span className="font-label text-label-md px-2 py-0.5 rounded bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">{invitation.status === "pending" ? `Pending · ${invitation.role}` : invitation.role}</span>
                    </li>
                  ))}
                  {!email && invitations.length === 0 && <li className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">No member records available.</li>}
                </ul>
                {(workspaceRole === "owner" || workspaceRole === "admin") && (
                  <button type="button" onClick={goToInvites} className="w-full px-3 py-2 rounded border border-light-outline-variant dark:border-dark-outline-variant font-label text-label-md text-light-on-surface dark:text-dark-on-surface">Invite teammates</button>
                )}
              </Panel>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
