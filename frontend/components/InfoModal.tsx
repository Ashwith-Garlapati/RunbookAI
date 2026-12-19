"use client";

import React from "react";
import { X, ShieldAlert, Sparkles } from "lucide-react";

interface InfoModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  providerName: string;
  description: string;
}

export function InfoModal({ isOpen, onClose, title, providerName, description }: InfoModalProps) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
      <div 
        className="relative w-full max-w-md p-6 bg-white dark:bg-stone-900 border border-stone-200 dark:border-stone-800 rounded-2xl shadow-2xl text-stone-900 dark:text-stone-100"
        role="dialog"
        aria-modal="true"
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-1 rounded-lg text-stone-400 hover:text-stone-600 dark:hover:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors"
          aria-label="Close modal"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-3 mb-4">
          <div className="p-2.5 bg-orange-100 dark:bg-orange-950/50 text-orange-600 dark:text-orange-400 rounded-xl">
            <Sparkles className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
            <p className="text-xs text-stone-500 dark:text-stone-400">Frontend-Only Demonstration Mode</p>
          </div>
        </div>

        <div className="space-y-3 text-sm text-stone-600 dark:text-stone-300 mb-6">
          <p>
            You selected <strong className="text-stone-900 dark:text-white font-medium">{providerName}</strong>.
          </p>
          <p className="p-3 bg-stone-50 dark:bg-stone-800/50 border border-stone-200 dark:border-stone-700/60 rounded-xl text-xs leading-relaxed">
            {description}
          </p>
          <p className="text-xs text-stone-500 dark:text-stone-400 italic">
            When connected in production, this will securely authenticate via OAuth2 / OIDC with signed gateway assertion assertions.
          </p>
        </div>

        <div className="flex justify-end gap-3">
          <button
            onClick={onClose}
            className="w-full px-4 py-2.5 bg-stone-900 dark:bg-stone-100 text-white dark:text-stone-900 text-sm font-medium rounded-xl hover:bg-stone-800 dark:hover:bg-white transition-colors"
          >
            Got it, back to sign up
          </button>
        </div>
      </div>
    </div>
  );
}
