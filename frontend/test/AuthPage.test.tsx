/**
 * Main authentication page tests.
 *
 * Covers OTP request + navigation to /verify-email, validation, and that the
 * Slack OIDC authenticates the user first; the Slack app is installed separately in onboarding Step 3.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockRouterPush = vi.fn().mockResolvedValue(undefined);
const mockRouterReplace = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    back: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

const mockAuth = {
  signInWithOAuth: vi.fn().mockResolvedValue({ data: {}, error: null }),
  signInWithOtp: vi.fn().mockResolvedValue({ data: {}, error: null }),
  verifyOtp: vi.fn().mockResolvedValue({ data: {}, error: null }),
  getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
};

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

vi.mock("@/lib/workspaceResolution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/workspaceResolution")>();
  return { ...actual };
});

import AuthPage from "../app/page";
import { PENDING_EMAIL_KEY, PENDING_EMAIL } from "./authTestHelpers";

describe("AuthPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
  });

  it("sends an OTP request and navigates to /verify-email on success", async () => {
    const user = userEvent.setup();
    render(<AuthPage />);

    const emailInput = await screen.findByLabelText(/work email/i);
    await user.type(emailInput, PENDING_EMAIL);
    await user.click(screen.getByRole("button", { name: /^continue$/i }));

    await waitFor(() => {
      expect(mockAuth.signInWithOtp).toHaveBeenCalledWith(
        expect.objectContaining({ email: PENDING_EMAIL })
      );
    });

    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/verify-email");
    });

    // Only the pending email is stored — never the OTP
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBe(PENDING_EMAIL);
    expect(sessionStorage.length).toBe(1);
  });

  it("normalizes whitespace around the email before sending", async () => {
    const user = userEvent.setup();
    render(<AuthPage />);

    const emailInput = await screen.findByLabelText(/work email/i);
    await user.type(emailInput, `  ${PENDING_EMAIL}  `);
    await user.click(screen.getByRole("button", { name: /^continue$/i }));

    await waitFor(() => {
      expect(mockAuth.signInWithOtp).toHaveBeenCalledWith(
        expect.objectContaining({ email: PENDING_EMAIL })
      );
    });
  });

  it("shows a validation error for a missing email and does not call Supabase", async () => {
    const user = userEvent.setup();
    render(<AuthPage />);

    await user.click(await screen.findByRole("button", { name: /^continue$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /enter your work email address/i
    );
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("shows a validation error for an invalid email and does not call Supabase", async () => {
    const user = userEvent.setup();
    render(<AuthPage />);

    const emailInput = await screen.findByLabelText(/work email/i);
    await user.type(emailInput, "not-an-email");
    await user.click(screen.getByRole("button", { name: /^continue$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/valid email address/i);
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("keeps the user on the page and shows an error when the OTP request fails", async () => {
    mockAuth.signInWithOtp.mockResolvedValue({
      data: {},
      error: { message: "rate limited" },
    });

    const user = userEvent.setup();
    render(<AuthPage />);

    const emailInput = await screen.findByLabelText(/work email/i);
    await user.type(emailInput, PENDING_EMAIL);
    await user.click(screen.getByRole("button", { name: /^continue$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/failed to send/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull();
  });

  it("does not store anything in sessionStorage when the OTP request fails", async () => {
    mockAuth.signInWithOtp.mockRejectedValue(new Error("network down"));

    const user = userEvent.setup();
    render(<AuthPage />);

    const emailInput = await screen.findByLabelText(/work email/i);
    await user.type(emailInput, PENDING_EMAIL);
    await user.click(screen.getByRole("button", { name: /^continue$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull();
  });

  it("authenticates the user with Slack OIDC and returns through the auth callback", async () => {
    const user = userEvent.setup();
    render(<AuthPage />);

    await user.click(await screen.findByRole("button", { name: /continue with slack/i }));

    await waitFor(() => {
      expect(mockAuth.signInWithOAuth).toHaveBeenCalledWith({
        provider: "slack_oidc",
        options: { redirectTo: `${window.location.origin}/auth/callback` },
      });
    });

    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("shows an error when Slack OIDC sign-in cannot be started", async () => {
    mockAuth.signInWithOAuth.mockResolvedValueOnce({
      data: {},
      error: { message: "provider is disabled" },
    });

    const user = userEvent.setup();
    render(<AuthPage />);

    await user.click(await screen.findByRole("button", { name: /continue with slack/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/unable to start slack sign-in.*provider is disabled/i);
  });

  it("keeps the Microsoft button disabled as Coming Soon", async () => {
    render(<AuthPage />);

    const msButton = await screen.findByRole("button", { name: /continue with microsoft/i });
    expect(msButton).toBeDisabled();
  });

});
