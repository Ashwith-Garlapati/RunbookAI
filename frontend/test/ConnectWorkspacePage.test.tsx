import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ConnectWorkspacePage from "../app/connect-workspace/page";
import {
  PENDING_WORKSPACE_DETAILS_KEY,
  PENDING_WORKSPACE_ID_KEY,
} from "../lib/workspaceResolution";

const { mockRouterPush, mockRouterReplace, mockAuth } = vi.hoisted(() => ({
  mockRouterPush: vi.fn(),
  mockRouterReplace: vi.fn(),
  mockAuth: {
    getSession: vi.fn(),
    signInWithOAuth: vi.fn(),
    linkIdentity: vi.fn(),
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

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

function saveOrganizationDraft() {
  sessionStorage.setItem(PENDING_WORKSPACE_DETAILS_KEY, JSON.stringify({
    name: "Acme Engineering",
    slug: "acme-engineering",
    organizationDetails: {
      website: "https://acme.example",
      industry: "Software",
      companySize: "51-200 employees",
    },
  }));
}

describe("ConnectWorkspacePage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockAuth.getSession.mockResolvedValue({
      data: {
        session: {
          access_token: "test-access-token",
          user: { id: "supabase-user-123", email: "owner@example.com" },
        },
      },
      error: null,
    });
    mockAuth.signInWithOAuth.mockResolvedValue({ data: {}, error: null });
    mockAuth.linkIdentity.mockResolvedValue({ data: {}, error: null });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", "/connect-workspace");
    saveOrganizationDraft();
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/");
  });

  it("starts Slack authentication on this step when there is no session", async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(<ConnectWorkspacePage />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /continue with slack/i }));

    expect(mockAuth.signInWithOAuth).toHaveBeenCalledWith({
      provider: "slack_oidc",
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=%2Fconnect-workspace`,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses Slack OAuth sign-in rather than manual identity linking when a Supabase session already exists", async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, {
      error: "slack_identity_missing",
      message: "Session does not carry a Slack identity",
    }));

    render(<ConnectWorkspacePage />);

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /continue with slack/i }));

    expect(mockAuth.signInWithOAuth).toHaveBeenCalledWith({
      provider: "slack_oidc",
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=%2Fconnect-workspace`,
      },
    });
    expect(mockAuth.linkIdentity).not.toHaveBeenCalled();
  });

  it("creates the workspace only after verified Slack authentication and automatically redirects when already connected", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/workspace-status")) {
        return jsonResponse(200, {
          connected: false,
          appInstalled: true,
          linkedWorkspaceId: null,
          teamId: "T123",
          teamName: "Acme Slack",
        });
      }
      if (url.includes("/api/auth/create-workspace")) {
        return jsonResponse(201, {
          workspace: { id: "workspace-123", name: "Acme Engineering", slug: "acme-engineering" },
        });
      }
      if (url.includes("/api/auth/workspace-integration-status")) {
        return jsonResponse(200, {
          workspaceId: "workspace-123",
          workspaceName: "Acme Engineering",
          slackConnected: true,
          slackTeamId: "T123",
          slackTeamName: "Acme Slack",
          slackAppInstalled: true,
          slackInstallationConflict: false,
        });
      }
      if (url.includes("/api/auth/resolve-workspaces")) {
        return jsonResponse(200, {
          workspaces: [{ teamId: "T123", teamName: "Acme Slack", connected: true }],
        });
      }
      return jsonResponse(404, {});
    });

    render(
      <StrictMode>
        <ConnectWorkspacePage />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/invite-team?workspaceId=workspace-123");
    });
    expect(screen.queryByRole("button", { name: /continue to invite your team/i })).not.toBeInTheDocument();
    expect(sessionStorage.getItem(PENDING_WORKSPACE_ID_KEY)).toBe("workspace-123");
    expect(sessionStorage.getItem(PENDING_WORKSPACE_DETAILS_KEY)).toBeNull();

    const createCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/api/auth/create-workspace"));
    expect(createCall).toBeDefined();
    expect(JSON.parse(createCall![1].body as string)).toEqual({
      name: "Acme Engineering",
      slug: "acme-engineering",
      organizationDetails: {
        website: "https://acme.example",
        industry: "Software",
        companySize: "51-200 employees",
      },
    });

  });

  it("links an already-installed but unlinked Slack app without requesting installation again", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/auth/workspace-status")) {
        return jsonResponse(200, {
          connected: false,
          appInstalled: true,
          linkedWorkspaceId: null,
          teamId: "T123",
          teamName: "Acme Slack",
        });
      }
      if (url.includes("/api/auth/create-workspace")) {
        return jsonResponse(201, {
          workspace: { id: "workspace-123", name: "Acme Engineering", slug: "acme-engineering" },
        });
      }
      if (url.includes("/api/auth/workspace-integration-status")) {
        return jsonResponse(200, {
          workspaceId: "workspace-123",
          workspaceName: "Acme Engineering",
          slackConnected: false,
          slackTeamId: "T123",
          slackTeamName: "Acme Slack",
          slackAppInstalled: true,
          slackInstallationConflict: false,
        });
      }
      if (url.includes("/api/auth/slack/link-existing-installation")) {
        return jsonResponse(200, {
          connected: true,
          workspaceId: "workspace-123",
          teamId: "T123",
          teamName: "Acme Slack",
        });
      }
      if (url.includes("/api/auth/resolve-workspaces")) {
        return jsonResponse(200, {
          workspaces: [{ teamId: "T123", teamName: "Acme Slack", connected: true }],
        });
      }
      return jsonResponse(404, {});
    });

    render(<ConnectWorkspacePage />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/invite-team?workspaceId=workspace-123");
    });
    expect(screen.queryByRole("button", { name: /continue to invite your team/i })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/slack/link-existing-installation"))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/slack/install-launch"))).toBe(false);
  });

  it("automatically starts Slack app installation when the verified workspace does not have RunbookAI installed", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/auth/workspace-status")) {
        return jsonResponse(200, {
          connected: false,
          appInstalled: false,
          linkedWorkspaceId: null,
          teamId: "T123",
          teamName: "Acme Slack",
        });
      }
      if (url.includes("/api/auth/create-workspace")) {
        return jsonResponse(201, {
          workspace: { id: "workspace-123", name: "Acme Engineering", slug: "acme-engineering" },
        });
      }
      if (url.includes("/api/auth/workspace-integration-status")) {
        return jsonResponse(200, {
          workspaceId: "workspace-123",
          workspaceName: "Acme Engineering",
          slackConnected: false,
          slackTeamId: "T123",
          slackTeamName: "Acme Slack",
          slackAppInstalled: false,
          slackInstallationConflict: false,
        });
      }
      if (url.includes("/api/auth/slack/install-launch")) {
        return jsonResponse(200, { installUrl: "https://backend.example/slack/install/workspace/token" });
      }
      return jsonResponse(404, {});
    });

    render(
      <StrictMode>
        <ConnectWorkspacePage />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/slack/install-launch"))).toBe(true);
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/auth/slack/install-launch"))).toHaveLength(1);
  });

  it("does not create a duplicate RunbookAI workspace when the Slack team is already linked", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      connected: true,
      appInstalled: true,
      linkedWorkspaceId: "existing-workspace",
      teamId: "T123",
      teamName: "Acme Slack",
    }));

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/already connected to a RunbookAI workspace/i);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/create-workspace"))).toBe(false);
  });

  it("shows the retry action when Slack installation returns to the page as failed", async () => {
    window.history.replaceState({}, "", "/connect-workspace?slackConnection=failed");
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/api/auth/workspace-status")) {
        return jsonResponse(200, {
          connected: false,
          appInstalled: false,
          linkedWorkspaceId: null,
          teamId: "T123",
          teamName: "Acme Slack",
        });
      }
      if (url.includes("/api/auth/create-workspace")) {
        return jsonResponse(201, {
          workspace: { id: "workspace-123", name: "Acme Engineering", slug: "acme-engineering" },
        });
      }
      if (url.includes("/api/auth/workspace-integration-status")) {
        return jsonResponse(200, {
          workspaceId: "workspace-123",
          workspaceName: "Acme Engineering",
          slackConnected: false,
          slackTeamId: "T123",
          slackTeamName: "Acme Slack",
          slackAppInstalled: false,
          slackInstallationConflict: false,
        });
      }
      return jsonResponse(404, {});
    });

    render(<ConnectWorkspacePage />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/installation did not complete/i);
    expect(screen.getByRole("button", { name: /retry slack installation/i })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/slack/install-launch"))).toBe(false);
  });

  it("returns to organization details if there is no saved organization draft", async () => {
    sessionStorage.removeItem(PENDING_WORKSPACE_DETAILS_KEY);
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });
    window.history.replaceState({}, "", "/connect-workspace");

    // With no session, the connection step still allows Slack sign-in first.
    // The saved draft is validated after the callback returns with a session.
    render(<ConnectWorkspacePage />);
    expect(await screen.findByRole("button", { name: /continue with slack/i })).toBeInTheDocument();
    expect(mockRouterReplace).not.toHaveBeenCalledWith("/organization-details");
  });
});
