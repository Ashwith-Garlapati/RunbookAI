"use client";

/**
 * Shared authentication shell.
 *
 * Encapsulates the RunbookAI split-screen authentication layout: the left
 * editorial branding panel, theme state management, and the theme toggle in
 * the right panel header. Page-specific auth content is passed as children.
 *
 * Used by both the main auth page and the email verification page so the
 * design language stays identical without duplicating the layout.
 */

import React, { useEffect, useState } from "react";

const BG_IMAGE_URL =
  "https://lh3.googleusercontent.com/aida/ALJJyrCSPTlwZ7qNcKtzriq-M8P2uM1QC6jGFZGt56B9vFbtwV5v08euH0sbtkqkwFzkNi7l4QLhHlD1v0NRXKwnLsC_skHcfIUqqRhWQDWx2nZNbNAeipAprKUsmc9dGjIPqsS7qMoO1Grjf0-2vdyCzShIBHLrCp0yIIxrlDf-5Z480Jh4kHwSXXUoodKxLT4G024NQuoLhvKUARMgia1wOhuQj7ZueqSCfazli9lKl_u_C72OjC71GNEfVg0fVCugCoHb";

export function useAuthTheme() {
  const [mounted, setMounted] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("dark");

  useEffect(() => {
    setMounted(true);
    try {
      const saved = localStorage.getItem("runbookai-theme");
      if (saved === "dark") {
        document.documentElement.classList.add("dark");
        setTheme("dark");
      } else {
        document.documentElement.classList.remove("dark");
        setTheme("light");
      }
    } catch {
      document.documentElement.classList.remove("dark");
      setTheme("light");
    }
  }, []);

  const toggleTheme = () => {
    const nextDark = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", nextDark);
    try {
      localStorage.setItem("runbookai-theme", nextDark ? "dark" : "light");
    } catch {}
    setTheme(nextDark ? "dark" : "light");
  };

  return { mounted, theme, toggleTheme };
}

interface AuthShellProps {
  theme: "light" | "dark";
  onToggleTheme: () => void;
  children: React.ReactNode;
}

export function AuthShell({ theme, onToggleTheme, children }: AuthShellProps) {
  return (
    <div className="h-screen w-full lg:h-dvh lg:w-full flex flex-col lg:flex-row overflow-hidden">
      {/* LEFT PANEL (~55% desktop): Full-Bleed Editorial Artwork, Brand Identity & Short Quote */}
      <aside className="anim-panel-left relative overflow-hidden flex flex-col justify-between w-full lg:w-[55%] h-full lg:h-screen bg-light-surface-container-low dark:bg-dark-surface-container-low border-b lg:border-b-0 lg:border-r border-light-outline-variant dark:border-dark-outline-variant px-gutter-lg py-gutter-lg sm:px-gutter-xl sm:py-gutter-xl lg:px-section lg:py-gutter-xl transition-colors duration-surface-enter ease-surface-enter flex-shrink-0">
        {/* Full-Bleed Responsive Background Image */}
        <img
          src={BG_IMAGE_URL}
          alt="Minimalist editorial artwork with layered stone planes and a warm terracotta ribbon"
          className="absolute inset-0 w-full h-full object-cover object-center dark:brightness-[0.55] dark:contrast-[1.08] transition-[filter] duration-surface-enter ease-surface-enter"
        />

        {/* Protective Scrim for Crisp Text Contrast in Light & Dark Modes */}
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-b from-light-surface/75 via-light-surface/15 to-light-surface/90 dark:from-dark-surface/85 dark:via-dark-surface/45 dark:to-dark-surface/95 transition-colors duration-surface-enter ease-surface-enter"
        />

        {/* Top Brand Mark */}
        <header className="anim-stagger-1 relative z-10 flex items-center justify-between gap-gutter-md flex-shrink-0">
          <a
            href="#top"
            className="inline-flex items-center gap-3 group focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary rounded-sm"
            aria-label="RunbookAI Home"
          >
            <div className="w-9 h-9 rounded bg-light-surface-container-lowest/90 dark:bg-dark-surface-container/90 border border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-center transition-colors duration-state-change">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M5 7H14C16.7614 7 19 9.23858 19 12C19 14.7614 16.7614 17 14 17H9" className="stroke-light-on-surface dark:stroke-dark-on-surface" strokeWidth="1.75" strokeLinecap="round" />
                <circle cx="5" cy="7" r="2.25" className="fill-light-on-surface dark:fill-dark-on-surface" />
                <circle cx="9" cy="17" r="2.25" className="fill-light-primary dark:fill-dark-primary" />
                <path d="M5 17H6.75" className="stroke-light-outline dark:stroke-dark-outline" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </div>
            <span className="font-headline text-title-md tracking-wider text-light-on-surface dark:text-dark-on-surface">RUNBOOK AI</span>
          </a>
        </header>

        {/* Bottom Short Runbook-AI Quote */}
        <div className="anim-stagger-3 relative z-10 max-w-md pt-section lg:pt-4 flex-shrink-0">
          <blockquote className="flex flex-col gap-gutter-sm">
            <h1 className="font-display text-headline-md lg:text-headline-lg text-light-on-surface dark:text-dark-on-surface text-balance">
              &quot;Clarity in every signal. Calm in every response.&quot;
            </h1>
            <p className="font-body text-body-md text-light-on-surface dark:text-dark-on-surface opacity-85">
              — Runbook-AI, built for resilient engineering teams.
            </p>
          </blockquote>
        </div>
      </aside>

      {/* RIGHT PANEL (~45% desktop): Page content with theme toggle */}
      <main className="anim-panel-right relative flex flex-col justify-between w-full lg:w-[45%] h-full lg:h-screen bg-light-surface dark:bg-dark-surface px-gutter-lg py-gutter-lg sm:px-gutter-xl sm:py-gutter-xl transition-colors duration-surface-enter ease-surface-enter flex-shrink-0 overflow-hidden">
        {/* Top-Right Theme Switcher */}
        <div className="flex items-center justify-end w-full flex-shrink-0">
          <button
            id="theme-toggle"
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex items-center justify-center gap-2 px-3 py-1.5 rounded-full border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-light-primary dark:focus-visible:outline-dark-primary transition-colors duration-state-change ease-state-change"
          >
            {theme === "dark" ? (
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                light_mode
              </span>
            ) : (
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                dark_mode
              </span>
            )}
            <span id="theme-label" className="font-label text-label-md">
              {theme === "dark" ? "Light" : "Dark"}
            </span>
          </button>
        </div>

        {children}
      </main>
    </div>
  );
}
