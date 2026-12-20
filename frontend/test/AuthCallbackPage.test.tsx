import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const { mockRouterReplace, mockAuth, mockResolveWorkspaces, mockRouteForResolution } = vi.hoisted(() => ({
  mockRouterReplace: vi.fn(),
  mockAuth: {
    getSession: vi.fn(),
  },
  mockResolveWorkspaces: vi.fn(),
  mockRouteForResolution: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

vi.mock("@/lib/workspaceResolution", () => ({
  resolveWorkspaces: mockResolveWorkspaces,
  routeForResolution: mockRouteForResolution,
}));

import AuthCallback from "../app/auth/callback/page";

describe("AuthCallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/auth/callback");
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: "verified-supabase-token" } },
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, "", "/");
  });

  it("returns authenticated invitees to the invitation before workspace resolution", async () => {
    window.history.replaceState({}, "", "/auth/callback?next=%2Faccept-invitation%3Ftoken%3Dinvite-token-value");

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/accept-invitation?token=invite-token-value");
    });
    expect(mockResolveWorkspaces).not.toHaveBeenCalled();
  });

  it("returns to the Slack connection step after Slack OIDC authentication when requested", async () => {
    window.history.replaceState({}, "", "/auth/callback?next=%2Fconnect-workspace");

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/connect-workspace");
    });
    expect(mockResolveWorkspaces).not.toHaveBeenCalled();
  });

  it("routes a first-time Slack-authenticated user to workspace creation", async () => {
    mockResolveWorkspaces.mockResolvedValue({
      kind: "ok",
      workspaces: [],
      redirectTo: "/workspace-selector",
    });
    mockRouteForResolution.mockReturnValue("/organization-details");

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/organization-details");
    });
    expect(mockResolveWorkspaces).toHaveBeenCalledWith("verified-supabase-token");
  });

  it("routes an existing Slack-authenticated member to their RunbookAI workspace", async () => {
    mockResolveWorkspaces.mockResolvedValue({
      kind: "ok",
      workspaces: [{ teamId: "T123", teamName: "Acme Slack", connected: true }],
      redirectTo: "/app",
    });
    mockRouteForResolution.mockReturnValue("/app");

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/app");
    });
    expect(mockResolveWorkspaces).toHaveBeenCalledWith("verified-supabase-token");
  });
});
