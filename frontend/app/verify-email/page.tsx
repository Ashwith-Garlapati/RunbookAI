"use client";

/**
 * Dedicated email OTP verification page.
 *
 * Flow: user arrives from the main auth page (pending email in sessionStorage),
 * enters the 6-digit code, verifies via Supabase, then the authenticated
 * session is used to resolve RunbookAI workspaces through the backend.
 *
 * On temporary backend failure the Supabase session is preserved so the user
 * can retry workspace resolution without requesting a new OTP.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import { AuthShell, useAuthTheme } from "@/components/AuthShell";
import {
  PENDING_EMAIL_KEY,
  resolveWorkspaces,
  routeForResolution,
} from "@/lib/workspaceResolution";

const OTP_LENGTH = 6;
const RESEND_COOLDOWN_SECONDS = 60;

type VerifyStatus =
  | "idle" // awaiting code entry
  | "verifying" // calling Supabase verifyOtp
  | "resolving" // Supabase OK, resolving workspaces
  | "success" // verified, about to navigate
  | "invalid_code" // wrong code
  | "expired_code" // code expired
  | "session_missing" // no Supabase session after verification
  | "resolution_temporary" // backend temporarily unavailable (retry allowed)
  | "resolution_failed"; // backend permanent failure (retry allowed with error)

interface ResolutionFailure {
  status: "resolution_temporary" | "resolution_failed";
  message: string;
}

function isDigit(ch: string) {
  return ch >= "0" && ch <= "9";
}

export default function VerifyEmailPage() {
  const router = useRouter();
  const { mounted, theme, toggleTheme } = useAuthTheme();

  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [digits, setDigits] = useState<string[]>(Array(OTP_LENGTH).fill(""));
  const [status, setStatus] = useState<VerifyStatus>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resending, setResending] = useState(false);
  const [resendError, setResendError] = useState("");

  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const verifyInFlight = useRef(false);

  // Initialize Supabase client and read the pending email
  useEffect(() => {
    try {
      setSupabase(getSupabaseBrowserClient());
    } catch (err) {
      console.error("Supabase client init failed:", err);
    }
    try {
      setPendingEmail(sessionStorage.getItem(PENDING_EMAIL_KEY));
    } catch {
      setPendingEmail(null);
    }
  }, []);

  // Redirect to the main auth page when there is no pending email
  useEffect(() => {
    if (mounted && pendingEmail === null) {
      router.replace("/");
    }
  }, [mounted, pendingEmail, router]);

  // Resend cooldown timer (cleaned up on unmount)
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setInterval(() => {
      setResendCooldown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  // Auto-focus the first field once mounted
  useEffect(() => {
    if (mounted) inputRefs.current[0]?.focus();
  }, [mounted]);

  const clearErrorStates = () => {
    setStatus("idle");
    setStatusMessage("");
    setResendError("");
  };

  const setDigit = (index: number, value: string) => {
    const clean = value.replace(/\D/g, "");
    if (!clean) {
      setDigits((prev) => prev.map((d, i) => (i === index ? "" : d)));
      return;
    }
    setDigits((prev) => {
      const next = [...prev];
      // Support typing multiple digits into one field (e.g. paste per field)
      for (let i = 0; i < clean.length && index + i < OTP_LENGTH; i++) {
        next[index + i] = clean[i];
      }
      const focusIndex = Math.min(index + clean.length, OTP_LENGTH - 1);
      inputRefs.current[focusIndex]?.focus();
      return next;
    });
    if (status !== "idle") clearErrorStates();
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !digits[index] && index > 0) {
      inputRefs.current[index - 1]?.focus();
      setDigits((prev) => prev.map((d, i) => (i === index - 1 ? "" : d)));
    } else if (e.key === "ArrowLeft" && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowRight" && index < OTP_LENGTH - 1) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const data = e.clipboardData?.getData?.("text") ?? "";
    const pasted = data.replace(/\D/g, "").slice(0, OTP_LENGTH);
    if (!pasted) return;
    const next = Array(OTP_LENGTH).fill("");
    pasted.split("").forEach((ch, i) => {
      next[i] = ch;
    });
    setDigits(next);
    if (status !== "idle") clearErrorStates();
    inputRefs.current[Math.min(pasted.length, OTP_LENGTH - 1)]?.focus();
  };

  /**
   * Resolve workspaces using the authenticated session.
   * Shared by the initial verification success and manual retries — no new
   * OTP is requested for a retry.
   */
  const resolveAfterAuth = useCallback(async (authClient: SupabaseClient) => {
    setStatus("resolving");
    setStatusMessage("");

    const { data: { session }, error: sessionError } = await authClient.auth.getSession();

    if (sessionError || !session?.access_token) {
      setStatus("session_missing");
      setStatusMessage(
        "Your sign-in session could not be established. Request a new code and try again."
      );
      return;
    }

    const result = await resolveWorkspaces(session.access_token);

    if (result.kind === "ok") {
      setStatus("success");
      setStatusMessage("Verified! Taking you to your workspace…");
      const destination = routeForResolution(result);
      // Small delay so the success state is perceivable before navigation
      setTimeout(() => router.push(destination), 600);
      return;
    }

    if (result.kind === "unauthorized" || result.kind === "email_unverified") {
      setStatus("resolution_failed");
      setStatusMessage(
        result.kind === "unauthorized"
          ? "Your session is no longer valid. Request a new code to sign in again."
          : "Your email must be verified before workspace access can be checked."
      );
      return;
    }

    if (result.kind === "temporary" || result.kind === "network") {
      setStatus("resolution_temporary");
      setStatusMessage(
        result.message ?? "Could not verify workspace membership — please try again."
      );
      return;
    }

    setStatus("resolution_failed");
    setStatusMessage(result.message || "Workspace configuration issue — contact administrator.");
  }, [router]);

  const handleVerify = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!supabase || !pendingEmail) return;

    // Prevent duplicate verification submissions
    if (verifyInFlight.current) return;

    const code = digits.join("");
    if (code.length !== OTP_LENGTH || digits.some((d) => !isDigit(d))) {
      setStatus("invalid_code");
      setStatusMessage("Enter the full 6-digit verification code.");
      return;
    }

    verifyInFlight.current = true;
    setStatus("verifying");
    setStatusMessage("");

    try {
      const { error } = await supabase.auth.verifyOtp({
        email: pendingEmail,
        token: code,
        type: "email",
      });

      if (error) {
        const message = error.message.toLowerCase();
        if (message.includes("expired")) {
          setStatus("expired_code");
          setStatusMessage("This code has expired. Request a new one below.");
        } else {
          setStatus("invalid_code");
          setStatusMessage("Invalid code. Please check and try again.");
        }
        return;
      }

      await resolveAfterAuth(supabase);
    } catch {
      setStatus("resolution_temporary");
      setStatusMessage("Verification failed — check your connection and try again.");
    } finally {
      verifyInFlight.current = false;
    }
  };

  const handleRetryResolution = () => {
    if (!supabase || verifyInFlight.current) return;
    verifyInFlight.current = true;
    resolveAfterAuth(supabase).finally(() => {
      verifyInFlight.current = false;
    });
  };

  const handleResend = async () => {
    if (!supabase || !pendingEmail || resendCooldown > 0 || resending) return;

    setResending(true);
    setResendError("");

    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: pendingEmail,
        options: {
          emailRedirectTo: `${window.location.origin}/auth/callback`,
        },
      });
      if (error) {
        console.error("Email resend error:", error);
        setResendError(`Failed to resend code. ${error.message}`);
      } else {
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
      }
    } catch (err: any) {
      setResendError(`Failed to resend code. ${err?.message || "Please try again."}`);
    } finally {
      setResending(false);
    }
  };

  const handleChangeEmail = () => {
    try {
      sessionStorage.removeItem(PENDING_EMAIL_KEY);
    } catch {}
    router.push("/");
  };

  if (!mounted) {
    return null;
  }

  const code = digits.join("");
  const isComplete = code.length === OTP_LENGTH && !digits.some((d) => !isDigit(d));
  const busy = status === "verifying" || status === "resolving";
  const hasError =
    status === "invalid_code" ||
    status === "expired_code" ||
    status === "session_missing" ||
    status === "resolution_temporary" ||
    status === "resolution_failed";
  const errorIcon =
    status === "expired_code" ? "schedule" :
    status === "session_missing" ? "no_accounts" :
    status === "resolution_temporary" ? "cloud_off" : "error";

  return (
    <AuthShell theme={theme} onToggleTheme={toggleTheme}>
      <div className="w-full max-w-[448px] mx-auto flex-1 flex flex-col justify-center py-gutter-md gap-gutter-lg overflow-y-auto overflow-x-hidden pr-2">
        {/* Header */}
        <header className="flex flex-col gap-gutter-sm flex-shrink-0">
          <h2 id="verify-heading" className="font-headline text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
            Check your email
          </h2>
          <p id="verify-subheading" className="font-body text-body-md text-light-on-surface-variant dark:text-dark-on-surface-variant text-pretty">
            We sent a 6-digit verification code to{" "}
            <span id="verify-email-address" className="font-label text-label-md text-light-primary dark:text-dark-primary">
              {pendingEmail ?? "your email"}
            </span>
            . Enter it below to continue.
          </p>
        </header>

        {/* Success banner */}
        {status === "success" && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-start gap-gutter-sm p-3.5 rounded-md border border-light-primary/30 dark:border-dark-primary/30 bg-light-primary/5 dark:bg-dark-primary/5 flex-shrink-0"
          >
            <span className="material-symbols-outlined text-[18px] text-light-primary dark:text-dark-primary shrink-0 mt-0.5" aria-hidden="true">
              check_circle
            </span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface flex-1">
              {statusMessage}
            </span>
          </div>
        )}

        {/* Error banner (invalid / expired / session / resolution failures) */}
        {hasError && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex items-start gap-gutter-sm p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 flex-shrink-0"
          >
            <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0 mt-0.5" aria-hidden="true">
              {errorIcon}
            </span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface flex-1">
              {statusMessage}
            </span>
          </div>
        )}

        {/* OTP input form */}
        <form id="otp-verify-form" noValidate onSubmit={handleVerify} className="flex flex-col gap-gutter-md flex-shrink-0">
          <fieldset disabled={busy || status === "success"} className="flex flex-col gap-1.5 border-0 p-0 m-0">
            <legend className="sr-only">Verification code</legend>
            <div id="otp-input-group" className="flex gap-2 justify-between" onPaste={handlePaste}>
              {digits.map((digit, index) => (
                <input
                  key={index}
                  ref={(el) => {
                    inputRefs.current[index] = el;
                  }}
                  id={`otp-digit-${index}`}
                  type="text"
                  inputMode="numeric"
                  autoComplete={index === 0 ? "one-time-code" : "off"}
                  aria-label={`Digit ${index + 1} of ${OTP_LENGTH}`}
                  aria-invalid={hasError && status !== "resolution_temporary" && status !== "resolution_failed" ? "true" : undefined}
                  aria-describedby={hasError ? "otp-error" : undefined}
                  maxLength={OTP_LENGTH}
                  value={digit}
                  onChange={(e) => setDigit(index, e.target.value)}
                  onKeyDown={(e) => handleKeyDown(index, e)}
                  onFocus={(e) => e.target.select()}
                  className={`w-full h-12 text-center font-body text-body-lg text-light-on-surface dark:text-dark-on-surface rounded-md border bg-light-surface-container-lowest dark:bg-dark-surface-container-low focus:ring-1 focus:ring-light-primary dark:focus:ring-dark-primary focus:outline-none transition-[border-color,box-shadow] duration-state-change ease-state-change disabled:opacity-60 ${
                    hasError && status !== "resolution_temporary" && status !== "resolution_failed"
                      ? "border-light-error dark:border-dark-error"
                      : "border-light-outline-variant dark:border-dark-outline-variant"
                  }`}
                />
              ))}
            </div>
            {hasError && (
              <span id="otp-error" className="font-body text-body-sm text-light-error dark:text-dark-error">
                {statusMessage}
              </span>
            )}
          </fieldset>

          {/* Verify button — loading state while verifying or resolving */}
          <button
            id="otp-verify-btn"
            type="submit"
            disabled={!isComplete || busy || status === "success"}
            className="w-full inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-2.5 rounded bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary hover:opacity-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary active:scale-[0.99] transition-[opacity,transform] duration-state-change ease-state-change disabled:opacity-70"
          >
            {busy && (
              <span className="w-4 h-4 rounded-full border-2 border-light-on-primary dark:border-dark-on-primary border-t-transparent dark:border-t-transparent anim-spin" aria-hidden="true" />
            )}
            <span className="font-label text-label-lg">
              {status === "verifying" ? "Verifying…" : status === "resolving" ? "Checking your workspaces…" : "Verify"}
            </span>
          </button>

          {/* Retry workspace resolution without a new OTP (session preserved) */}
          {(status === "resolution_temporary" || status === "resolution_failed") && (
            <button
              id="otp-retry-resolution-btn"
              type="button"
              onClick={handleRetryResolution}
              className="w-full inline-flex items-center justify-center gap-2 px-gutter-md py-2.5 rounded border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container dark:hover:bg-dark-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-colors duration-state-change ease-state-change"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                refresh
              </span>
              <span className="font-label text-label-lg">Try checking workspaces again</span>
            </button>
          )}
        </form>

        {/* Resend + Change email row */}
        <div className="flex items-center justify-between gap-2 flex-shrink-0">
          <button
            id="otp-change-email-link"
            type="button"
            onClick={handleChangeEmail}
            className="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 rounded-sm"
          >
            Change email
          </button>
          <button
            id="otp-resend-btn"
            type="button"
            onClick={handleResend}
            disabled={resendCooldown > 0 || resending || busy || status === "success"}
            className="font-label text-label-sm text-light-primary dark:text-dark-primary hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 rounded-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {resending
              ? "Resending…"
              : resendCooldown > 0
                ? `Resend in ${resendCooldown}s`
                : "Resend code"}
          </button>
        </div>

        {/* Resend error */}
        {resendError && (
          <div
            role="alert"
            aria-live="polite"
            className="flex items-start gap-gutter-sm p-3.5 rounded-md border border-light-error/40 dark:border-dark-error/40 bg-light-error/5 dark:bg-dark-error/5 flex-shrink-0"
          >
            <span className="material-symbols-outlined text-[18px] text-light-error dark:text-dark-error shrink-0 mt-0.5" aria-hidden="true">
              error
            </span>
            <span className="font-body text-body-sm text-light-on-surface dark:text-dark-on-surface flex-1">
              {resendError}
            </span>
          </div>
        )}

        {/* Footer */}
        <footer className="w-full max-w-[448px] mx-auto pt-gutter-md border-t border-light-outline-variant dark:border-dark-outline-variant flex flex-col gap-1.5 text-center sm:text-left flex-shrink-0">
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
