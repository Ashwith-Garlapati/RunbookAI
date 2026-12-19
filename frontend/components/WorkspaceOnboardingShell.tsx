"use client";

import type { ReactNode } from "react";
import { useAuthTheme } from "@/components/AuthShell";

const ONBOARDING_STEPS = [
  "1. Workspace",
  "2. Details",
  "3. Slack",
  "4. Team",
  "5. Review",
  "6. Ready",
];

interface WorkspaceOnboardingShellProps {
  currentStep: number;
  children: ReactNode;
}

export function WorkspaceOnboardingShell({
  currentStep,
  children,
}: WorkspaceOnboardingShellProps) {
  const { mounted, theme, toggleTheme } = useAuthTheme();

  if (!mounted) return null;

  return (
    <div className="min-h-screen w-full flex flex-col bg-light-surface dark:bg-dark-surface text-light-on-surface dark:text-dark-on-surface">
      <header className="w-full border-b border-light-outline-variant dark:border-dark-outline-variant bg-light-surface dark:bg-dark-surface px-gutter-lg py-gutter-md sm:px-gutter-xl">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-gutter-md">
          <a
            aria-label="RunbookAI"
            className="inline-flex items-center gap-2.5 rounded-sm"
            href="/"
          >
            <div className="w-8 h-8 rounded bg-light-surface-container-lowest dark:bg-dark-surface-container border border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-center">
              <svg aria-hidden="true" fill="none" height="18" viewBox="0 0 24 24" width="18">
                <path d="M5 7H14C16.7614 7 19 9.23858 19 12C19 14.7614 16.7614 17 14 17H9" className="stroke-light-on-surface dark:stroke-dark-on-surface" strokeLinecap="round" strokeWidth="1.75" />
                <circle cx="5" cy="7" r="2.25" className="fill-light-on-surface dark:fill-dark-on-surface" />
                <circle cx="9" cy="17" r="2.25" className="fill-light-primary dark:fill-dark-primary" />
                <path d="M5 17H6.75" className="stroke-light-outline dark:stroke-dark-outline" strokeLinecap="round" strokeWidth="1.75" />
              </svg>
            </div>
            <span className="font-headline text-title-md tracking-wider text-light-on-surface dark:text-dark-on-surface">
              RUNBOOK AI
            </span>
          </a>

          <nav aria-label="Onboarding progress" className="hidden md:flex items-center gap-2">
            {ONBOARDING_STEPS.map((step, index) => {
              const stepNumber = index + 1;
              const isComplete = stepNumber < currentStep;
              const isCurrent = stepNumber === currentStep;

              return (
                <div key={step} className="flex items-center gap-2">
                  {stepNumber > 1 && (
                    <span aria-hidden="true" className="w-3 h-px bg-light-outline-variant dark:bg-dark-outline-variant" />
                  )}
                  <span
                    aria-current={isCurrent ? "step" : undefined}
                    className={
                      isCurrent
                        ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container"
                        : isComplete
                          ? "inline-flex items-center gap-1 text-light-on-surface dark:text-dark-on-surface px-1.5"
                          : "font-label text-label-md text-light-on-surface-variant dark:text-dark-on-surface-variant px-1.5"
                    }
                  >
                    {isCurrent && <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-light-primary dark:bg-dark-primary" />}
                    {isComplete && <span aria-hidden="true" className="material-symbols-outlined text-[15px] text-status-resolved">check_circle</span>}
                    <span className="font-label text-label-md">{step}</span>
                  </span>
                </div>
              );
            })}
          </nav>

          <button
            id="theme-toggle"
            type="button"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex items-center justify-center gap-2 px-3 py-1.5 rounded-full border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface transition-colors duration-state-change"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
              {theme === "dark" ? "light_mode" : "dark_mode"}
            </span>
            <span id="theme-label" className="font-label text-label-md">
              {theme === "dark" ? "Light" : "Dark"}
            </span>
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center px-gutter-lg py-gutter-xl sm:px-gutter-xl">
        {children}
      </main>

      <footer className="w-full px-gutter-lg py-gutter-md sm:px-gutter-xl border-t border-light-outline-variant dark:border-dark-outline-variant">
        <div className="max-w-5xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-gutter-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
          <span className="font-body text-body-sm">RunbookAI Workspace Onboarding</span>
          <div className="flex items-center gap-gutter-md">
            <a className="font-body text-body-sm underline underline-offset-2 hover:text-light-on-surface dark:hover:text-dark-on-surface" href="#terms">Terms</a>
            <a className="font-body text-body-sm underline underline-offset-2 hover:text-light-on-surface dark:hover:text-dark-on-surface" href="#privacy">Privacy</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
