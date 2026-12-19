import React from "react";

export function BrandLogo({ className = "" }: { className?: string }) {
  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <div className="relative flex items-center justify-center w-8 h-8 rounded-lg bg-orange-600 dark:bg-orange-600 text-white shadow-sm shadow-orange-500/20">
        <svg
          className="w-4 h-4 text-white"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
        </svg>
      </div>
      <div className="flex flex-col">
        <span className="font-bold tracking-wider text-sm uppercase text-stone-900 dark:text-stone-100 font-sans">
          Runbook<span className="text-orange-600 dark:text-orange-500">AI</span>
        </span>
      </div>
    </div>
  );
}
