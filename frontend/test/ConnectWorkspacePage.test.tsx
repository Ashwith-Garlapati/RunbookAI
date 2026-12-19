import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { mockRouterPush, mockRouterReplace, mockAuth } = vi.hoisted(() => ({
  mockRouterPush: vi.fn(),
  mockRouterReplace: vi.fn(),
  mockAuth: {
    getSession: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    back: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

import ConnectWorkspacePage from "../app/connect-workspace/page";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

describe("ConnectWorkspacePage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.getSession.mockResolvedValue({
      data: {
        session: {
          access_token: "test-access-token",
          user: { id: "supabase-user-123", email: "owner@example.com" },
        },
      },
      error: null,
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", "/connect-workspace?workspaceId=workspace-123");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/");
  });

  it("redirects to organization details if no RunbookAI workspace id is present", async () => {
    window.history.replaceState({}, "", "/connect-workspace");

    render(<ConnectWorkspacePage />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/organization-details");
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads and displays the server-verified Slack connection for the workspace", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      slackConnected: true,
      slackTeamName: "Acme Slack",
    }));

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("status", { name: "Slack connection status" })).toHaveTextContent("Slack connected");
    expect(screen.getByText(/RunbookAI is connected to Acme Slack/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/auth/workspace-integration-status"),
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer test-access-token",
          }),
          body: JSON.stringify({ workspaceId: "workspace-123" }),
        }),
      );
    });
  });

  it("shows the Slack administrator instructions when the workspace is not connected", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      slackConnected: false,
      slackTeamId: "T123",
      slackTeamName: "Acme Slack",
      slackAppInstalled: false,
      slackInstallationConflict: false,
    }));

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("button", { name: /install runbookai in acme slack/i })).toBeInTheDocument();
    expect(screen.getByText(/Slack app installation is required/i)).toBeInTheDocument();
  });

  it("continues to team invitations after the backend confirms Slack is connected", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      slackConnected: true,
      slackTeamName: "Acme Slack",
    }));

    render(<ConnectWorkspacePage />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /continue to team roles/i }));

    expect(mockRouterPush).toHaveBeenCalledWith("/invite-team?workspaceId=workspace-123");
  });

  it("does not allow onboarding to continue while Slack is disconnected", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      slackConnected: false,
      slackTeamName: null,
      slackAppInstalled: false,
      slackInstallationConflict: false,
    }));

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("button", { name: /connect slack/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /skip slack/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue to team roles/i })).toBeDisabled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });


  it("blocks installation when the authenticated Slack team is linked to another RunbookAI workspace", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      slackConnected: false,
      slackTeamId: "T123",
      slackTeamName: "Acme Slack",
      slackAppInstalled: true,
      slackInstallationConflict: true,
    }));

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/already linked to a different RunbookAI workspace/i);
    expect(screen.queryByRole("button", { name: /connect slack/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue to team roles/i })).toBeDisabled();
  });

  it("returns to sign in when the status endpoint rejects the session", async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "unauthorized" }));

    render(<ConnectWorkspacePage />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/");
    });
  });
});
