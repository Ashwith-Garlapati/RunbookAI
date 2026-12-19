"use client";

/**
 * Slack OIDC callback handler.
 *
 * First checks whether the authenticated Slack team already has RunbookAI
 * installed. New Slack users are sent to workspace creation; existing
 * installations continue through the standard workspace-resolution flow.
 * Email magic-link callbacks do not carry Slack identity and fall back to the
 * shared email-based workspace resolver.
 */

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import {
  getBackendUrl,
  resolveWorkspaces,
  routeForResolution,
} from "@/lib/workspaceResolution";

interface SlackWorkspaceStatus {
  connected: boolean;
  teamId: string;
  teamName: string | null;
  redirectTo: string;
}

export default function AuthCallback() {
  const router = useRouter();
  const [status, setStatus] = useState<"loading" | "success" | "error">("loading");
  const [message, setMessage] = useState("Completing sign-in…");

  useEffect(() => {
    let cancelled = false;

    const navigate = (destination: string) => {
      if (cancelled) return;
      setStatus("success");
      setMessage(
        destination === "/organization-details"
          ? "Slack sign-in complete. Let's create your RunbookAI workspace…"
          : "Sign-in complete. Taking you to your workspace…",
      );
      router.replace(destination);
    };

    const fail = (nextMessage: string) => {
      if (cancelled) return;
      setStatus("error");
      setMessage(nextMessage);
    };

    const handleCallback = async () => {
      try {
        const supabase = getSupabaseBrowserClient();
        const {
          data: { session },
          error: sessionError,
        } = await supabase.auth.getSession();

        if (cancelled) return;

        if (sessionError || !session?.access_token) {
          fail("Sign-in failed. The link may have expired. Please try again.");
          return;
        }

        // Invitation sign-in is a continuation of an existing, token-bound flow.
        // Accept only this one known internal destination; never treat a callback
        // query parameter as an arbitrary redirect target.
        const requestedNext = new URLSearchParams(window.location.search).get("next");
        if (requestedNext) {
          try {
            const nextUrl = new URL(requestedNext, window.location.origin);
            if (
              nextUrl.origin === window.location.origin &&
              nextUrl.pathname === "/accept-invitation" &&
              nextUrl.searchParams.has("token")
            ) {
              navigate(`${nextUrl.pathname}${nextUrl.search}`);
              return;
            }
          } catch {
            // Fall through to the normal verified workspace-resolution path.
          }
        }

        // The backend derives Slack team identity from the verified Supabase
        // user. Do not send a team ID from the browser.
        const workspaceStatusResponse = await fetch(
          `${getBackendUrl()}/api/auth/workspace-status`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${session.access_token}`,
            },
            body: JSON.stringify({}),
          },
        );

        const workspaceStatusPayload = (await workspaceStatusResponse
          .json()
          .catch(() => ({}))) as Partial<SlackWorkspaceStatus> & {
            error?: string;
            message?: string;
          };

        if (cancelled) return;

        if (workspaceStatusResponse.status === 401) {
          fail("Your session is no longer valid. Please sign in again.");
          return;
        }

        if (workspaceStatusResponse.ok && typeof workspaceStatusPayload.connected === "boolean") {
          if (!workspaceStatusPayload.connected) {
            // A Slack app install cannot be associated until a RunbookAI
            // workspace has been created. The required install step follows
            // later in workspace onboarding.
            navigate(workspaceStatusPayload.redirectTo === "/organization-details"
              ? workspaceStatusPayload.redirectTo
              : "/organization-details");
            return;
          }
        } else if (
          workspaceStatusResponse.status !== 400 ||
          workspaceStatusPayload.error !== "slack_identity_missing"
        ) {
          fail(
            workspaceStatusPayload.message ??
              "Could not check whether RunbookAI is installed in your Slack workspace. Please try again.",
          );
          return;
        }

        // Existing installation or an email-link callback without Slack OIDC
        // identity: resolve the user's actual RunbookAI memberships.
        const result = await resolveWorkspaces(session.access_token);

        if (cancelled) return;

        if (result.kind === "ok") {
          navigate(routeForResolution(result));
          return;
        }

        if (result.kind === "unauthorized") {
          fail("Your session is no longer valid. Please sign in again.");
          return;
        }

        if (result.kind === "email_unverified") {
          fail("Your email address must be verified before workspace access can be checked.");
          return;
        }

        if (result.kind === "temporary" || result.kind === "network") {
          fail("Failed to verify your workspace. Please try again.");
          return;
        }

        fail(
          result.kind === "configuration"
            ? "Workspace configuration issue — contact administrator."
            : "Failed to resolve workspaces. Please try again.",
        );
      } catch (error) {
        console.error("Slack authentication callback failed:", error);
        fail("An unexpected error occurred while completing sign-in. Please try again.");
      }
    };

    void handleCallback();
    return () => {
      cancelled = true;
    };
  }, [router]);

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
