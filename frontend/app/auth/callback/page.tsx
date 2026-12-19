"use client";

/**
 * Slack OIDC callback handler.
 *
 * Exchanges the OAuth code for a Supabase session, then resolves RunbookAI
 * workspaces through the shared backend resolution flow — the same mechanism
 * the email OTP verification path uses. Email OTP verification does NOT route
 * through this page; it is handled by /verify-email.
 */

import { useEffect, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { resolveWorkspaces, routeForResolution } from "@/lib/workspaceResolution";

export default function AuthCallback() {
  const [status, setStatus] = useState<"loading" | "success" | "error">("loading");
  const [message, setMessage] = useState("Completing sign-in…");

  useEffect(() => {
    const handleCallback = async () => {
      const supabase = getSupabaseBrowserClient();

      try {
        // Exchange the auth code for a session (detectSessionInUrl handles most cases)
        const { data: { session }, error } = await supabase.auth.getSession();

        if (error || !session?.access_token) {
          setStatus("error");
          setMessage("Sign-in failed. The link may have expired. Please try again.");
          return;
        }

        // Resolve eligible workspaces through the shared backend flow.
        // The backend verifies the Supabase JWT and derives identity from it.
        const result = await resolveWorkspaces(session.access_token);

        if (result.kind === "ok") {
          setStatus("success");
          setMessage("Sign-in complete. Taking you to your workspace…");
          const destination = routeForResolution(result);
          setTimeout(() => {
            window.location.href = destination;
          }, 800);
          return;
        }

        if (result.kind === "unauthorized") {
          setStatus("error");
          setMessage("Your session is no longer valid. Please sign in again.");
          return;
        }

        if (result.kind === "temporary" || result.kind === "network") {
          setStatus("error");
          setMessage("Failed to verify workspace. Please try again.");
          return;
        }

        setStatus("error");
        setMessage(
          result.kind === "configuration"
            ? "Workspace configuration issue — contact administrator."
            : "Failed to resolve workspaces. Please try again."
        );
      } catch (err) {
        console.error("Callback error:", err);
        setStatus("error");
        setMessage("An unexpected error occurred. Please try again.");
      }
    };

    handleCallback();
  }, []);

  return (
    <div className="h-screen w-full flex items-center justify-center bg-light-surface dark:bg-dark-surface">
      <div className="flex flex-col items-center gap-4 text-center max-w-sm px-6">
        {status === "loading" && (
          <span className="w-8 h-8 rounded-full border-2 border-light-primary dark:border-dark-primary border-t-transparent dark:border-t-transparent anim-spin" aria-hidden="true" />
        )}
        {status === "success" && (
          <span className="material-symbols-outlined text-[48px] text-light-primary dark:text-dark-primary" aria-hidden="true">
            check_circle
          </span>
        )}
        {status === "error" && (
          <span className="material-symbols-outlined text-[48px] text-light-error dark:text-dark-error" aria-hidden="true">
            error
          </span>
        )}
        <p
          role={status === "error" ? "alert" : "status"}
          aria-live="polite"
          className="font-body text-body-md text-light-on-surface dark:text-dark-on-surface"
        >
          {message}
        </p>
        {status === "error" && (
          <a
            href="/"
            className="font-label text-label-md text-light-primary dark:text-dark-primary hover:underline underline-offset-4"
          >
            Back to sign in
          </a>
        )}
      </div>
    </div>
  );
}
