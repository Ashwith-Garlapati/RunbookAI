/**
 * Shared test helpers for auth flow tests.
 */

import { vi } from "vitest";

export interface MockSupabaseAuth {
  signInWithOAuth: ReturnType<typeof vi.fn>;
  signInWithOtp: ReturnType<typeof vi.fn>;
  verifyOtp: ReturnType<typeof vi.fn>;
  getSession: ReturnType<typeof vi.fn>;
}

export function createMockSupabaseAuth(): MockSupabaseAuth {
  return {
    signInWithOAuth: vi.fn().mockResolvedValue({ data: {}, error: null }),
    signInWithOtp: vi.fn().mockResolvedValue({ data: {}, error: null }),
    verifyOtp: vi.fn().mockResolvedValue({ data: {}, error: null }),
    getSession: vi.fn().mockResolvedValue({
      data: {
        session: {
          access_token: "test-access-token",
          user: { id: "supabase-user-123", email: "user@example.com" },
        },
      },
      error: null,
    }),
  };
}

export const mockRouterPush = vi.fn();
export const mockRouterReplace = vi.fn();

/** Stub global fetch and return the mock for assertions. */
export function stubFetch(handler: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", handler);
  return handler;
}

/** Create a JSON Response-like object for mocked fetch. */
export function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

export const PENDING_EMAIL = "alex@company.com";
export const PENDING_EMAIL_KEY = "runbookai-pending-email";
