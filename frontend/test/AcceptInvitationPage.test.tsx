import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { mockAuth } = vi.hoisted(() => ({
  mockAuth: {
    getSession: vi.fn(),
    signInWithOAuth: vi.fn(),
    signInWithOtp: vi.fn(),
  },
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

vi.mock("@/lib/workspaceResolution", () => ({
  getBackendUrl: () => "http://backend.test",
}));

import AcceptInvitationPage from "../app/accept-invitation/page";

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe("AcceptInvitationPage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    mockAuth.signInWithOAuth.mockResolvedValue({ data: {}, error: null });
    mockAuth.signInWithOtp.mockResolvedValue({ data: {}, error: null });
    fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {
      email: "teammate@example.com",
      role: "member",
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      expiresAt: "2027-01-01T00:00:00.000Z",
    }));
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", "/accept-invitation?token=secure-invitation-token-12345678901234567890");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/");
  });

  it("shows the invited workspace, email and assigned role", async () => {
    render(<AcceptInvitationPage />);
    expect(await screen.findByRole("heading", { name: "Join Acme Engineering" })).toBeInTheDocument();
    expect(screen.getByText(/teammate@example.com/)).toBeInTheDocument();
    expect(screen.getByText(/member/)).toBeInTheDocument();
  });

  it("uses the standard auth callback and returns to this invitation for Slack sign-in", async () => {
    render(<AcceptInvitationPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Continue with Slack" }));

    expect(mockAuth.signInWithOAuth).toHaveBeenCalledWith(expect.objectContaining({
      provider: "slack_oidc",
      options: expect.objectContaining({
        redirectTo: expect.stringContaining("/auth/callback?next="),
      }),
    }));
    const redirectTo = mockAuth.signInWithOAuth.mock.calls[0][0].options.redirectTo as string;
    expect(decodeURIComponent(redirectTo)).toContain("/accept-invitation?token=secure-invitation-token");
  });

  it("sends an email sign-in link to the invited address and preserves the invitation", async () => {
    render(<AcceptInvitationPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /continue with teammate@example.com/i }));

    expect(mockAuth.signInWithOtp).toHaveBeenCalledWith(expect.objectContaining({
      email: "teammate@example.com",
      options: expect.objectContaining({
        emailRedirectTo: expect.stringContaining("/auth/callback?next="),
        shouldCreateUser: true,
      }),
    }));
    expect(await screen.findByText(/secure sign-in email has been sent/i)).toBeInTheDocument();
  });
});
