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
  getBackendUrl: () => "http://backend.test",
  resolveWorkspaces: mockResolveWorkspaces,
  routeForResolution: mockRouteForResolution,
}));

import AuthCallback from "../app/auth/callback/page";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

describe("AuthCallback", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/auth/callback");
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: "verified-supabase-token" } },
      error: null,
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
  });

  it("returns authenticated invitees to the invitation instead of normal workspace onboarding", async () => {
    window.history.replaceState({}, "", "/auth/callback?next=%2Faccept-invitation%3Ftoken%3Dinvite-token-value");
    fetchMock.mockResolvedValue(jsonResponse(200, {
      connected: false,
      teamId: "T123",
      teamName: "Acme Slack",
      redirectTo: "/organization-details",
    }));

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/accept-invitation?token=invite-token-value");
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockResolveWorkspaces).not.toHaveBeenCalled();
  });

  it("routes a first-time Slack sign-in to workspace creation when RunbookAI is not installed", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      connected: false,
      teamId: "T123",
      teamName: "Acme Slack",
      redirectTo: "/organization-details",
    }));

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/organization-details");
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://backend.test/api/auth/workspace-status",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer verified-supabase-token",
        }),
        body: JSON.stringify({}),
      }),
    );
    expect(mockResolveWorkspaces).not.toHaveBeenCalled();
  });

  it("still routes to workspace creation when the Slack app is installed but not linked to a RunbookAI workspace", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      connected: false,
      appInstalled: true,
      linkedWorkspaceId: null,
      teamId: "T123",
      teamName: "Acme Slack",
      redirectTo: "/organization-details",
    }));

    render(<AuthCallback />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/organization-details");
    });
    expect(mockResolveWorkspaces).not.toHaveBeenCalled();
  });

  it("resolves existing RunbookAI workspaces when the signed-in Slack team already has the app", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      connected: true,
      teamId: "T123",
      teamName: "Acme Slack",
      redirectTo: "/workspace-selector",
    }));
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

  it("falls back to email workspace resolution when the callback has no Slack OIDC identity", async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, {
      error: "slack_identity_missing",
    }));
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
});
