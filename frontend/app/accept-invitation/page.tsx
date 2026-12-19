"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { getBackendUrl } from "@/lib/workspaceResolution";

function buildInvitationCallbackUrl(token: string): string {
  const callback = new URL("/auth/callback", window.location.origin);
  const next = new URL("/accept-invitation", window.location.origin);
  next.searchParams.set("token", token);
  callback.searchParams.set("next", `${next.pathname}${next.search}`);
  return callback.toString();
}

type InvitationPreview = {
  email: string;
  role: "admin" | "member";
  workspaceId: string;
  workspaceName: string;
  expiresAt: string;
};

export default function AcceptInvitationPage() {
  const [token, setToken] = useState<string | null>(null);
  const [invitation, setInvitation] = useState<InvitationPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [sendingLink, setSendingLink] = useState(false);
  const [emailCodeSent, setEmailCodeSent] = useState(false);
  const [emailCode, setEmailCode] = useState("");
  const [verifyingCode, setVerifyingCode] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const accept = useCallback(async (inviteToken: string, accessToken: string) => {
    setAccepting(true);
    setError(null);
    try {
      const response = await fetch(`${getBackendUrl()}/api/auth/invitations/accept`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ token: inviteToken }),
      });
      const payload = await response.json().catch(() => ({})) as {
        workspaceId?: string;
        message?: string;
        role?: string;
      };
      if (!response.ok || !payload.workspaceId) {
        setError(payload.message ?? "This invitation could not be accepted. Sign in with the invited email address.");
        return;
      }
      window.location.replace(`/workspace-ready?workspaceId=${encodeURIComponent(payload.workspaceId)}&joined=1`);
    } catch (acceptError) {
      console.error("Workspace invitation acceptance failed:", acceptError);
      setError("Unable to accept the invitation. Check your connection and try again.");
    } finally {
      setAccepting(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const inviteToken = new URLSearchParams(window.location.search).get("token");
        if (!inviteToken) {
          setError("This invitation link is missing its security token.");
          return;
        }
        setToken(inviteToken);
        const [previewResponse, sessionResponse] = await Promise.all([
          fetch(`${getBackendUrl()}/api/auth/invitations/preview`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: inviteToken }),
          }),
          getSupabaseBrowserClient().auth.getSession(),
        ]);
        const preview = await previewResponse.json().catch(() => ({})) as InvitationPreview & { message?: string };
        if (cancelled) return;
        if (!previewResponse.ok) {
          setError(preview.message ?? "This invitation is invalid, expired, or has already been used.");
          return;
        }
        setInvitation(preview);
        const session = sessionResponse.data.session;
        if (session?.access_token) {
          await accept(inviteToken, session.access_token);
        }
      } catch (loadError) {
        console.error("Invitation link could not be loaded:", loadError);
        if (!cancelled) setError("Unable to load this invitation. Please try again.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [accept]);

  const signInWithSlack = async () => {
    if (!token) return;
    setError(null);
    const redirectTo = buildInvitationCallbackUrl(token);
    const { error: signInError } = await getSupabaseBrowserClient().auth.signInWithOAuth({
      provider: "slack_oidc",
      options: { redirectTo },
    });
    if (signInError) setError(signInError.message);
  };

  const sendEmailSignInCode = async () => {
    if (!invitation) return;
    setSendingLink(true);
    setError(null);
    try {
      const { error: signInError } = await getSupabaseBrowserClient().auth.signInWithOtp({
        email: invitation.email,
        options: { shouldCreateUser: true },
      });
      if (signInError) {
        setError(signInError.message);
        return;
      }
      setEmailCode("");
      setEmailCodeSent(true);
      setMessage(`A 6-digit sign-in code has been sent to ${invitation.email}. Enter it below to accept the invitation.`);
    } catch (sendError) {
      console.error("Invitation sign-in code request failed:", sendError);
      setError("Unable to send a sign-in code. Please try again.");
    } finally {
      setSendingLink(false);
    }
  };

  const verifyEmailCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!invitation || !token || verifyingCode) return;
    const normalizedCode = emailCode.trim();
    if (!/^\d{6}$/.test(normalizedCode)) {
      setError("Enter the 6-digit code from your email.");
      return;
    }

    setVerifyingCode(true);
    setError(null);
    try {
      const { data, error: verifyError } = await getSupabaseBrowserClient().auth.verifyOtp({
        email: invitation.email,
        token: normalizedCode,
        type: "email",
      });
      if (verifyError) {
        setError(verifyError.message);
        return;
      }

      let accessToken = data.session?.access_token;
      if (!accessToken) {
        const sessionResult = await getSupabaseBrowserClient().auth.getSession();
        accessToken = sessionResult.data.session?.access_token;
      }
      if (!accessToken) {
        setError("Your email was verified, but RunbookAI could not establish a session. Please sign in and reopen the invitation.");
        return;
      }
      await accept(token, accessToken);
    } catch (verifyError) {
      console.error("Invitation email verification failed:", verifyError);
      setError("Unable to verify this code. Please try again.");
    } finally {
      setVerifyingCode(false);
    }
  };

  return (
    <main className="min-h-screen w-full flex items-center justify-center bg-light-surface dark:bg-dark-surface px-gutter-lg py-gutter-xl">
      <section className="w-full max-w-lg rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low p-gutter-xl flex flex-col gap-gutter-lg">
        <a href="/" className="font-label text-label-sm tracking-wider text-light-on-surface-variant dark:text-dark-on-surface-variant">RUNBOOKAI</a>
        {loading ? (
          <div role="status" aria-label="Loading invitation" className="py-10 flex justify-center">
            <span className="w-7 h-7 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent anim-spin" aria-hidden="true" />
          </div>
        ) : error && !invitation ? (
          <div role="alert" className="flex flex-col gap-3">
            <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface">Invitation unavailable</h1>
            <p className="font-body text-body-sm text-light-error dark:text-dark-error">{error}</p>
            <a href="/" className="font-label text-label-md text-light-primary dark:text-dark-primary underline underline-offset-2">Return to RunbookAI</a>
          </div>
        ) : invitation ? (
          <>
            <header className="flex flex-col gap-2">
              <span className="font-label text-label-sm uppercase tracking-[0.14em] text-light-primary dark:text-dark-primary">Workspace invitation</span>
              <h1 className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface">Join {invitation.workspaceName}</h1>
              <p className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant">
                You were invited as a <strong className="capitalize">{invitation.role}</strong> using <strong>{invitation.email}</strong>.
              </p>
            </header>
            {message && <div role="status" className="rounded-md border border-light-outline-variant dark:border-dark-outline-variant p-3 font-body text-body-sm text-light-on-surface dark:text-dark-on-surface">{message}</div>}
            {error && <div role="alert" className="rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 p-3 font-body text-body-sm text-light-error dark:text-dark-error">{error}</div>}
            {!emailCodeSent && (
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={signInWithSlack}
                  disabled={accepting || !token}
                  className="w-full px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md disabled:opacity-50"
                >
                  Continue with Slack
                </button>
                <button
                  type="button"
                  onClick={sendEmailSignInCode}
                  disabled={sendingLink || accepting}
                  className="w-full px-gutter-lg py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface font-label text-label-md disabled:opacity-50"
                >
                  {sendingLink ? "Sending code…" : `Send code to ${invitation.email}`}
                </button>
              </div>
            )}
            {emailCodeSent && (
              <form onSubmit={verifyEmailCode} className="flex flex-col gap-3">
                <label className="flex flex-col gap-1.5">
                  <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">6-digit verification code</span>
                  <input
                    aria-label="6-digit verification code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                    value={emailCode}
                    onChange={(event) => setEmailCode(event.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
                    className="w-full px-3.5 py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface"
                  />
                </label>
                <button
                  type="submit"
                  disabled={verifyingCode || accepting || emailCode.length !== 6}
                  className="w-full px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary font-label text-label-md disabled:opacity-50"
                >
                  {verifyingCode ? "Verifying code…" : "Verify code and accept invitation"}
                </button>
                <button
                  type="button"
                  onClick={sendEmailSignInCode}
                  disabled={sendingLink || verifyingCode}
                  className="self-center font-label text-label-sm text-light-primary dark:text-dark-primary underline underline-offset-2 disabled:opacity-50"
                >
                  {sendingLink ? "Sending another code…" : "Resend code"}
                </button>
              </form>
            )}
            {accepting && <p role="status" className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">Accepting your invitation…</p>}
            <p className="font-body text-body-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              You must sign in with the invited email address. The link expires on {new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(invitation.expiresAt))}.
            </p>
          </>
        ) : null}
      </section>
    </main>
  );
}
