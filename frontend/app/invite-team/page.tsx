"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { WorkspaceOnboardingShell } from "@/components/WorkspaceOnboardingShell";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

type WorkspaceInvitation = {
  id: string;
  workspaceId: string;
  email: string;
  role: "admin" | "member";
  status: "pending" | "accepted" | "expired" | "revoked";
  expiresAt: string;
  createdAt: string;
};

type InvitationResponse = {
  invitation: WorkspaceInvitation;
  invitationUrl: string;
  emailSent: boolean;
  deliveryMessage: string;
};

type SlackMemberSuggestion = {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
};

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

export default function InviteTeamPage() {
  const router = useRouter();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState("your workspace");
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [invitations, setInvitations] = useState<WorkspaceInvitation[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showSlackSuggestions, setShowSlackSuggestions] = useState(false);
  const [slackSuggestions, setSlackSuggestions] = useState<SlackMemberSuggestion[]>([]);
  const [slackSuggestionsLoading, setSlackSuggestionsLoading] = useState(false);
  const [slackSuggestionsError, setSlackSuggestionsError] = useState<string | null>(null);

  const invitationsUrl = useCallback((id: string) =>
    `${getBackendUrl()}/api/auth/workspaces/${encodeURIComponent(id)}/invitations`,
  []);
  const slackMembersUrl = useCallback((id: string) =>
    `${getBackendUrl()}/api/auth/workspaces/${encodeURIComponent(id)}/slack-members`,
  []);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const requestedWorkspaceId = new URLSearchParams(window.location.search).get("workspaceId");
        if (!requestedWorkspaceId) {
          router.replace("/organization-details");
          return;
        }
        setWorkspaceId(requestedWorkspaceId);

        const supabase = getSupabaseBrowserClient();
        const { data: { session }, error: sessionError } = await supabase.auth.getSession();
        if (cancelled) return;
        if (sessionError || !session?.access_token) {
          router.replace("/");
          return;
        }
        setAccessToken(session.access_token);

        const response = await fetch(invitationsUrl(requestedWorkspaceId), {
          method: "GET",
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const payload = await response.json().catch(() => ({})) as {
          workspace?: { name?: string };
          invitations?: WorkspaceInvitation[];
          message?: string;
        };
        if (cancelled) return;
        if (response.status === 401) {
          router.replace("/");
          return;
        }
        if (!response.ok) {
          setError(payload.message ?? "You do not have permission to manage invitations for this workspace.");
          return;
        }
        setWorkspaceName(payload.workspace?.name ?? "your workspace");
        setInvitations(payload.invitations ?? []);
      } catch (loadError) {
        console.error("Workspace invitations failed to load:", loadError);
        if (!cancelled) {
          setError(
            `Could not reach the RunbookAI backend at ${getBackendUrl()}. Confirm the backend is running and NEXT_PUBLIC_BACKEND_URL points to it.`,
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [invitationsUrl, router]);

  useEffect(() => {
    const query = email.trim();
    if (!showSlackSuggestions || !workspaceId || !accessToken || query.length < 2) {
      setSlackSuggestions([]);
      setSlackSuggestionsLoading(false);
      setSlackSuggestionsError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setSlackSuggestionsLoading(true);
      setSlackSuggestionsError(null);

      try {
        const response = await fetch(
          `${slackMembersUrl(workspaceId)}?q=${encodeURIComponent(query)}`,
          {
            method: "GET",
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: controller.signal,
          },
        );
        const payload = await response.json().catch(() => ({})) as {
          members?: SlackMemberSuggestion[];
          message?: string;
        };

        if (cancelled) return;
        if (response.status === 401) {
          router.replace("/");
          return;
        }
        if (!response.ok) {
          setSlackSuggestions([]);
          setSlackSuggestionsError(
            payload.message ?? "Slack suggestions are unavailable. You can still enter an email manually.",
          );
          return;
        }

        setSlackSuggestions(payload.members ?? []);
      } catch (searchError) {
        if (!cancelled && !(searchError instanceof DOMException && searchError.name === "AbortError")) {
          console.error("Slack member suggestions failed:", searchError);
          setSlackSuggestions([]);
          setSlackSuggestionsError("Slack suggestions are temporarily unavailable. You can still enter an email manually.");
        }
      } finally {
        if (!cancelled) setSlackSuggestionsLoading(false);
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [accessToken, email, router, showSlackSuggestions, slackMembersUrl, workspaceId]);

  const handleInvite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!workspaceId || !accessToken || submitting) return;

    const normalizedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setError("Enter a valid email address.");
      return;
    }

    setSubmitting(true);
    setError(null);
    setFeedback(null);
    setLatestInviteUrl(null);
    setCopied(false);

    try {
      const response = await fetch(invitationsUrl(workspaceId), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ email: normalizedEmail, role }),
      });
      const payload = await response.json().catch(() => ({})) as Partial<InvitationResponse> & { message?: string };
      if (response.status === 401) {
        router.replace("/");
        return;
      }
      if (!response.ok || !payload.invitation) {
        setError(payload.message ?? "We couldn't create this invitation. Check the email and try again.");
        return;
      }

      setInvitations((current) => [
        payload.invitation!,
        ...current.filter((item) => item.id !== payload.invitation!.id),
      ]);
      setEmail("");
      setShowSlackSuggestions(false);
      setSlackSuggestions([]);
      setLatestInviteUrl(payload.invitationUrl ?? null);
      setFeedback(payload.deliveryMessage ?? (payload.emailSent ? "Invitation email sent." : "Invitation created."));
    } catch (inviteError) {
      console.error("Workspace invitation creation failed:", inviteError);
      setError("Unable to send the invitation. Check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (invitationId: string) => {
    if (!workspaceId || !accessToken || revokingId) return;
    setRevokingId(invitationId);
    setError(null);
    try {
      const response = await fetch(
        `${invitationsUrl(workspaceId)}/${encodeURIComponent(invitationId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );
      const payload = await response.json().catch(() => ({})) as {
        invitation?: WorkspaceInvitation;
        message?: string;
      };
      if (!response.ok || !payload.invitation) {
        setError(payload.message ?? "Unable to revoke this invitation.");
        return;
      }
      setInvitations((current) => current.map((item) =>
        item.id === invitationId ? payload.invitation! : item,
      ));
    } catch (revokeError) {
      console.error("Workspace invitation revocation failed:", revokeError);
      setError("Unable to revoke this invitation. Try again.");
    } finally {
      setRevokingId(null);
    }
  };

  const copyInviteLink = async () => {
    if (!latestInviteUrl) return;
    try {
      await navigator.clipboard.writeText(latestInviteUrl);
      setCopied(true);
    } catch {
      setError("Clipboard access is unavailable. Select and copy the invitation link manually.");
    }
  };

  const continueToReview = () => {
    if (!workspaceId || loading || submitting || revokingId) return;
    router.push(`/review-workspace?workspaceId=${encodeURIComponent(workspaceId)}`);
  };

  return (
    <WorkspaceOnboardingShell currentStep={3}>
      <div className="anim-enter w-full max-w-[680px] flex flex-col gap-gutter-xl">
        <div className="flex md:hidden items-center justify-between gap-2 pb-gutter-sm border-b border-light-outline-variant dark:border-dark-outline-variant">
          <span className="font-label text-label-md text-light-primary dark:text-dark-primary">Step 3 of 5</span>
          <span className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant">Invite your team</span>
        </div>

        <header className="flex flex-col gap-gutter-sm">
          <span className="font-label text-label-md uppercase tracking-[0.14em] text-light-primary dark:text-dark-primary">
            Build your response team
          </span>
          <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
            Invite your team to {workspaceName}.
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            Add teammates now and choose the access level they should receive. This step is optional—you can skip it and invite people later.
          </p>
        </header>

        <section className="rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low p-gutter-lg flex flex-col gap-gutter-md">
          <div className="flex flex-col gap-1">
            <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Invite a teammate</h2>
            <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
              Invitations expire after 7 days. The assigned role takes effect when the invite is accepted.
            </p>
          </div>

          <form onSubmit={handleInvite} className="flex flex-col gap-gutter-md">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="invitee-email" className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                Work email address
              </label>
              <div className="relative">
                <input
                  id="invitee-email"
                  type="text"
                  inputMode="email"
                  required
                  maxLength={320}
                  autoComplete="off"
                  aria-autocomplete="list"
                  aria-expanded={showSlackSuggestions && email.trim().length >= 2}
                  aria-controls="slack-member-suggestions"
                  placeholder="Search by name or email"
                  value={email}
                  onFocus={() => {
                    if (email.trim().length >= 2) setShowSlackSuggestions(true);
                  }}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    setShowSlackSuggestions(true);
                    setSlackSuggestions([]);
                    setSlackSuggestionsError(null);
                    setError(null);
                  }}
                  onBlur={(event) => {
                    const nextTarget = event.relatedTarget;
                    if (!(nextTarget instanceof Node) || !event.currentTarget.parentElement?.contains(nextTarget)) {
                      setShowSlackSuggestions(false);
                    }
                  }}
                  className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
                />

                {showSlackSuggestions && email.trim().length >= 2 && (
                  <div
                    id="slack-member-suggestions"
                    role="listbox"
                    aria-label="Slack workspace members"
                    className="absolute z-20 mt-1 w-full max-h-64 overflow-y-auto rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container shadow-lg"
                  >
                    {slackSuggestionsLoading ? (
                      <p role="status" className="px-3.5 py-3 font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        Searching your Slack workspace…
                      </p>
                    ) : slackSuggestionsError ? (
                      <p role="status" className="px-3.5 py-3 font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        {slackSuggestionsError}
                      </p>
                    ) : slackSuggestions.length > 0 ? (
                      slackSuggestions.map((member) => (
                        <button
                          key={member.id}
                          type="button"
                          role="option"
                          aria-selected={false}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setEmail(member.email);
                            setShowSlackSuggestions(false);
                            setSlackSuggestions([]);
                            setSlackSuggestionsError(null);
                          }}
                          className="w-full flex items-center gap-3 px-3.5 py-2.5 text-left hover:bg-light-surface-container dark:hover:bg-dark-surface-container focus:bg-light-surface-container dark:focus:bg-dark-surface-container focus:outline-none"
                        >
                          {member.avatarUrl ? (
                            <img src={member.avatarUrl} alt="" className="w-9 h-9 rounded-full object-cover" />
                          ) : (
                            <span className="w-9 h-9 rounded-full bg-light-surface-container dark:bg-dark-surface-container flex items-center justify-center font-label text-label-md text-light-on-surface dark:text-dark-on-surface">
                              {member.name.slice(0, 1).toUpperCase()}
                            </span>
                          )}
                          <span className="min-w-0 flex-1 flex flex-col">
                            <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface truncate">
                              {member.name}
                            </span>
                            <span className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">
                              {member.email}
                            </span>
                          </span>
                          <span className="font-label text-label-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            Slack
                          </span>
                        </button>
                      ))
                    ) : (
                      <p className="px-3.5 py-3 font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        No matching Slack members. You can still invite any email address.
                      </p>
                    )}
                  </div>
                )}
              </div>
              <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Start typing a name or email to find people in your connected Slack workspace. You can also invite someone outside Slack.
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="workspace-role"
                className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface"
              >
                Workspace role
              </label>
              <select
                id="workspace-role"
                value={role}
                onChange={(event) => setRole(event.target.value as "admin" | "member")}
                className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none"
              >
                <option value="member">Member — respond to incidents and collaborate</option>
                <option value="admin">Admin — manage workspace settings and team</option>
              </select>
              <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Owner access cannot be granted through an invitation.
              </p>
            </div>

            <button
              type="submit"
              disabled={loading || submitting || !accessToken || !email.trim()}
              className="w-full sm:w-auto self-start inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 disabled:opacity-60"
            >
              {submitting && <span className="w-4 h-4 rounded-full border-2 border-current border-t-transparent anim-spin" aria-hidden="true" />}
              <span className="font-label text-label-lg">{submitting ? "Creating invitation…" : "Send invitation"}</span>
            </button>
          </form>

          {feedback && (
            <div role="status" aria-live="polite" className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant p-3 flex flex-col gap-2">
              <p className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{feedback}</p>
              {latestInviteUrl && (
                <>
                  <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    You can also copy this one-time link and share it directly with the invitee.
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    aria-label="Invitation link"
                    readOnly
                    value={latestInviteUrl}
                    onFocus={(event) => event.currentTarget.select()}
                    className="min-w-0 flex-1 px-3 py-2 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container text-body-xs text-light-on-surface dark:text-dark-on-surface"
                  />
                  <button type="button" onClick={copyInviteLink} className="px-3 py-2 rounded border border-light-outline-variant dark:border-dark-outline-variant font-label text-label-md">
                    {copied ? "Copied" : "Copy link"}
                  </button>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        <section className="flex flex-col gap-gutter-md">
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <h2 className="font-title text-title-md text-light-on-surface dark:text-dark-on-surface">Invitations</h2>
              <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Review pending invitations and their assigned roles.
              </p>
            </div>
            <span className="font-label text-label-sm rounded-full px-2.5 py-1 bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant">
              {invitations.filter((item) => item.status === "pending").length} pending
            </span>
          </div>

          {loading ? (
            <div role="status" aria-label="Loading invitations" className="py-7 flex justify-center">
              <span className="w-6 h-6 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
            </div>
          ) : invitations.length === 0 ? (
            <div className="rounded-md border border-dashed border-light-outline-variant dark:border-dark-outline-variant p-gutter-lg text-center">
              <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
                No invitations yet. You can invite teammates now or skip this step.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-md border border-light-outline-variant dark:border-dark-outline-variant">
              <table className="w-full text-left">
                <thead className="bg-light-surface-container-low dark:bg-dark-surface-container">
                  <tr>
                    <th className="px-3 py-2.5 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Email</th>
                    <th className="px-3 py-2.5 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Role</th>
                    <th className="px-3 py-2.5 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Status</th>
                    <th className="px-3 py-2.5 font-label text-label-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Expires</th>
                    <th className="px-3 py-2.5"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {invitations.map((invitation) => (
                    <tr key={invitation.id} className="border-t border-light-outline-variant dark:border-dark-outline-variant">
                      <td className="px-3 py-3 font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{invitation.email}</td>
                      <td className="px-3 py-3 font-label text-label-sm capitalize text-light-on-surface-variant dark:text-dark-on-surface-variant">{invitation.role}</td>
                      <td className="px-3 py-3 font-label text-label-sm capitalize text-light-on-surface-variant dark:text-dark-on-surface-variant">{invitation.status}</td>
                      <td className="px-3 py-3 font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">{formatDate(invitation.expiresAt)}</td>
                      <td className="px-3 py-3 text-right">
                        {invitation.status === "pending" && (
                          <button
                            type="button"
                            disabled={revokingId === invitation.id}
                            onClick={() => handleRevoke(invitation.id)}
                            className="font-label text-label-sm text-light-error dark:text-dark-error underline underline-offset-2 disabled:opacity-50"
                          >
                            {revokingId === invitation.id ? "Revoking…" : "Revoke"}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {error && (
          <div role="alert" aria-live="polite" className="rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 p-3.5">
            <p className="font-body text-body-sm text-light-error dark:text-dark-error">{error}</p>
          </div>
        )}

        <footer className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-gutter-md pt-gutter-md border-t border-light-outline-variant dark:border-dark-outline-variant">
          <a
            href={workspaceId ? `/connect-workspace?workspaceId=${encodeURIComponent(workspaceId)}` : "/"}
            className="inline-flex items-center gap-1.5 font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_back</span>
            Back to Slack connection
          </a>
          <div className="flex flex-col sm:flex-row gap-2">
            <button
              type="button"
              onClick={continueToReview}
              disabled={!workspaceId || loading || submitting || Boolean(revokingId)}
              className="px-gutter-md py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant font-label text-label-md text-light-on-surface dark:text-dark-on-surface disabled:opacity-50"
            >
              Skip for now
            </button>
            <button
              type="button"
              onClick={continueToReview}
              disabled={!workspaceId || loading || submitting || Boolean(revokingId)}
              className="inline-flex items-center justify-center gap-2 px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md disabled:opacity-50"
            >
              Continue to review
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">arrow_forward</span>
            </button>
          </div>
        </footer>
        <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant text-right">
          You can return to this page later to invite more teammates or revoke pending invitations.
        </p>
      </div>
    </WorkspaceOnboardingShell>
  );
}
