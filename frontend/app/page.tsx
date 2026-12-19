"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { AuthShell, useAuthTheme } from "@/components/AuthShell";
import { PENDING_EMAIL_KEY } from "@/lib/workspaceResolution";

export default function AuthPage() {
  const router = useRouter();
  const { mounted, theme, toggleTheme } = useAuthTheme();
  const [isSignInMode, setIsSignInMode] = useState(false);
  const [infoBanner, setInfoBanner] = useState<{ message: string; icon: string } | null>(null);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState("");
  const [isEmailChecking, setIsEmailChecking] = useState(false);
  const [loadingSlack, setLoadingSlack] = useState(false);
  const [loadingSso, setLoadingSso] = useState(false);

  // Supabase client (created after mount, browser-only)
  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);

  useEffect(() => {
    try {
      setSupabase(getSupabaseBrowserClient());
    } catch (err) {
      console.error("Supabase client init failed:", err);
    }
  }, []);

  const showInfo = (message: string, icon = "info") => {
    setInfoBanner({ message, icon });
  };

  // Authenticate the RunbookAI user with Slack OpenID Connect.
  // This is deliberately separate from the bot-app installation in onboarding Step 3.
  const handleSlackSignIn = async () => {
    if (!supabase) {
      showInfo("Slack sign-in is not ready yet. Please refresh and try again.", "error");
      return;
    }
    if (loadingSlack) return;

    setLoadingSlack(true);
    setInfoBanner(null);

    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "slack_oidc",
        options: { redirectTo: `${window.location.origin}/auth/callback` },
      });

      if (error) {
        console.error("Slack sign-in error:", error);
        showInfo(`Unable to start Slack sign-in. ${error.message}`, "error");
        setLoadingSlack(false);
      }
    } catch (error) {
      console.error("Slack sign-in exception:", error);
      const message = error instanceof Error ? error.message : "Please try again.";
      showInfo(`Unable to start Slack sign-in. ${message}`, "error");
      setLoadingSlack(false);
    }
  };

  // Email OTP Request — sends the code, then hands off to /verify-email
  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    if (!value) {
      setEmailError("Enter your work email address to continue.");
      return;
    }
    if (!emailRegex.test(value)) {
      setEmailError("Enter a valid email address (for example, alex@company.com).");
      return;
    }
    setEmailError("");
    setIsEmailChecking(true);

    if (!supabase) {
      setIsEmailChecking(false);
      return;
    }

    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: value,
        options: {
          emailRedirectTo: `${window.location.origin}/auth/callback`,
        },
      });
      if (error) {
        console.error("Email OTP error:", error);
        showInfo(`Failed to send verification code. ${error.message}`, "error");
      } else {
        // Remember only the pending email for the verification page.
        // The OTP itself is never stored in browser storage.
        try {
          sessionStorage.setItem(PENDING_EMAIL_KEY, value);
        } catch {}
        router.push("/verify-email");
      }
    } catch (err: any) {
      console.error("Email OTP exception:", err);
      showInfo(`Failed to send verification code. ${err?.message || "Please try again."}`, "error");
    } finally {
      setIsEmailChecking(false);
    }
  };

  // Handle SSO callback
  const handleSsoClick = () => {
    setLoadingSso(true);
    setTimeout(() => {
      setLoadingSso(false);
      showInfo("Enterprise SAML / OIDC single sign-on will be available when RunbookAI authentication is connected.", "domain_verification");
    }, 220);
  };

  const handleLegalClick = (docName: string) => {
    showInfo(`${docName} will open in your RunbookAI workspace documentation once connected.`, "description");
  };

  if (!mounted) {
    return null;
  }

  return (
    <AuthShell theme={theme} onToggleTheme={toggleTheme}>
      <div className="w-full max-w-[448px] mx-auto flex-1 flex flex-col justify-center py-gutter-md gap-gutter-lg overflow-y-auto overflow-x-hidden pr-2">
        {/* Header */}
        <header className="flex flex-col gap-gutter-sm flex-shrink-0">
          <h2 id="auth-heading" className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
            {isSignInMode ? "Sign in to RunbookAI" : "Create your workspace"}
          </h2>
          <p id="auth-subheading" className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            {isSignInMode
              ? "Return to your incident timelines, investigations, and runbooks."
              : "Start managing incidents and investigating problems with RunbookAI."}
          </p>
          <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
            <span id="auth-switch-prompt">{isSignInMode ? "New to RunbookAI?" : "Already have an account?"}</span>
            <button
              id="auth-mode-toggle"
              type="button"
              onClick={() => {
                setIsSignInMode((prev) => !prev);
                setInfoBanner(null);
              }}
              className="font-medium text-light-primary dark:text-dark-primary hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary rounded-sm ml-1"
            >
              {isSignInMode ? "Create workspace" : "Sign in"}
            </button>
          </p>
        </header>

        {/* Dynamic Informational / Confirmation Alert (Frontend-only feedback) */}
        {infoBanner && (
          <div
            id="auth-info-banner"
            role="alert"
            aria-live="polite"
            className="flex items-start gap-gutter-sm p-3.5 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface flex-shrink-0"
          >
            <span id="auth-info-icon" className="material-symbols-outlined text-[18px] text-light-primary dark:text-dark-primary shrink-0 mt-0.5" aria-hidden="true">
              {infoBanner.icon}
            </span>
            <span id="auth-info-text" className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface flex-1">
              {infoBanner.message}
            </span>
            <button
              id="auth-info-dismiss"
              type="button"
              onClick={() => setInfoBanner(null)}
              aria-label="Dismiss message"
              className="text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface p-0.5 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                close
              </span>
            </button>
          </div>
        )}

        {/* Authentication providers (Slack is intentionally connected later in onboarding) */}
        <section aria-label="Authentication providers" className="flex flex-col gap-gutter-sm flex-shrink-0">
          {/* Primary authentication: Slack OIDC sign-in, not app installation. */}
          <button
            id="slack-signin-btn"
            type="button"
            onClick={handleSlackSignIn}
            disabled={loadingSlack}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-md bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary active:scale-[0.99] transition-[opacity,transform,background-color] duration-state-change ease-state-change disabled:opacity-70"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
              <path d="M5.04 15.14a2.52 2.52 0 11-2.52-2.52h2.52v2.52zm1.27 0a2.52 2.52 0 115.04 0v6.32a2.52 2.52 0 11-5.04 0v-6.32z" fill="#E01E5A" />
              <path d="M8.83 5.04a2.52 2.52 0 112.52-2.52v2.52H8.83zm0 1.27a2.52 2.52 0 110 5.04H2.52a2.52 2.52 0 110-5.04h6.31z" fill="#36C5F0" />
              <path d="M18.96 8.83a2.52 2.52 0 112.52 2.52h-2.52V8.83zm-1.27 0a2.52 2.52 0 11-5.04 0V2.52a2.52 2.52 0 115.04 0v6.31z" fill="#2EB67D" />
              <path d="M15.17 18.96a2.52 2.52 0 11-2.52 2.52v-2.52h2.52zm0-1.27a2.52 2.52 0 110-5.04h6.31a2.52 2.52 0 110 5.04h-6.31z" fill="#ECB22E" />
            </svg>
            <span className="font-label text-label-lg whitespace-nowrap">
              {loadingSlack ? "Connecting to Slack…" : "Continue with Slack"}
            </span>
          </button>
          {/* Microsoft - Coming Soon (Disabled) */}
          <button
            type="button"
            data-provider="Microsoft"
            disabled
            className="min-w-0 inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-md border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container cursor-not-allowed"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
              <rect x="2" y="2" width="9.5" height="9.5" fill="#F25022" />
              <rect x="12.5" y="2" width="9.5" height="9.5" fill="#7FBA00" />
              <rect x="2" y="12.5" width="9.5" height="9.5" fill="#00A4EF" />
              <rect x="12.5" y="12.5" width="9.5" height="9.5" fill="#FFB900" />
            </svg>
            <span className="font-label text-label-lg whitespace-nowrap">Continue with Microsoft</span>
            <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-xs font-label text-light-on-surface-variant dark:text-dark-on-surface-variant bg-light-outline-variant/50 dark:bg-dark-outline-variant/50" aria-label="Coming soon">
              Coming soon
            </span>
          </button>
        </section>

        {/* Divider */}
        <div className="flex items-center gap-3 flex-shrink-0" aria-hidden="true">
          <div className="h-px flex-1 bg-light-outline-variant dark:bg-dark-outline-variant" />
          <span className="font-label text-label-md tracking-wider text-light-on-surface-variant dark:text-dark-on-surface-variant uppercase">
            OR CONTINUE WITH WORK EMAIL
          </span>
          <div className="h-px flex-1 bg-light-outline-variant dark:bg-dark-outline-variant" />
        </div>

        {/* Passwordless Work Email Form - Request OTP */}
        <form id="work-email-form" noValidate onSubmit={handleEmailSubmit} className="flex flex-col gap-gutter-md flex-shrink-0">
          <label className="flex flex-col gap-1.5">
            <span className="font-label text-label-md text-light-on-surface dark:text-dark-on-surface">Work email</span>
            <input
              id="work-email-input"
              type="email"
              name="email"
              autoComplete="email"
              inputMode="email"
              placeholder="name@company.com"
              aria-describedby="work-email-error"
              aria-invalid={emailError ? "true" : undefined}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (emailError) setEmailError("");
              }}
              className={`w-full px-3.5 py-2.5 rounded border bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-body-md text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant dark:placeholder:text-dark-on-surface-variant focus:border-light-primary dark:focus:border-dark-primary focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none transition-[border-color,box-shadow,background-color] duration-state-change ease-state-change ${
                emailError
                  ? "border-light-error dark:border-dark-error"
                  : "border-light-outline-variant dark:border-dark-outline-variant"
              }`}
            />
            {emailError && (
              <span id="work-email-error" role="alert" className="font-body text-body-sm text-light-error dark:text-dark-error">
                {emailError}
              </span>
            )}
          </label>

          <button
            id="email-continue-btn"
            type="submit"
            disabled={isEmailChecking}
            className="w-full inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary active:scale-[0.99] transition-[opacity,transform,background-color] duration-state-change ease-state-change disabled:opacity-70"
          >
            {isEmailChecking && (
              <span id="email-btn-spinner" className="w-4 h-4 rounded-full border-2 border-light-on-primary dark:border-dark-on-primary border-t-transparent dark:border-t-transparent anim-spin" aria-hidden="true" />
            )}
            <span id="email-btn-label" className="font-label text-label-lg">
              {isEmailChecking ? "Sending code…" : "Continue"}
            </span>
          </button>
        </form>


        {/* Secondary Company SSO Option */}
        <button
          id="company-sso-btn"
          type="button"
          onClick={handleSsoClick}
          disabled={loadingSso}
          className="w-full inline-flex items-center justify-center gap-2 px-gutter-md py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-colors duration-state-change ease-state-change disabled:opacity-70 flex-shrink-0"
        >
          <span className="material-symbols-outlined text-[18px] text-light-on-surface-variant dark:text-dark-on-surface-variant" aria-hidden="true">
            domain_verification
          </span>
          <span className="font-label text-label-lg">Continue with company SSO</span>
        </button>

        {/* Footer */}
        <footer className="w-full max-w-[448px] mx-auto pt-gutter-md border-t border-light-outline-variant dark:border-dark-outline-variant flex flex-col gap-1.5 text-center sm:text-left flex-shrink-0">
          <p className="font-body text-body-sm text-light-on-surface-variant dark:text-dark-on-surface-variant text-balance">
            By continuing, you agree to our{" "}
            <button
              type="button"
              onClick={() => handleLegalClick("Terms of Service")}
              className="legal-link underline underline-offset-2 hover:text-light-on-surface dark:hover:text-dark-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary rounded-sm"
            >
              Terms of Service
            </button>{" "}
            and{" "}
            <button
              type="button"
              onClick={() => handleLegalClick("Privacy Policy")}
              className="legal-link underline underline-offset-2 hover:text-light-on-surface dark:hover:text-dark-on-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary rounded-sm"
            >
              Privacy Policy
            </button>
            .
          </p>
          <p className="font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center justify-center sm:justify-start gap-1.5">
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              verified_user
            </span>
            <span>SOC 2 Type II aligned · End-to-end encrypted workspace</span>
          </p>
        </footer>
      </div>
    </AuthShell>
  );
}
