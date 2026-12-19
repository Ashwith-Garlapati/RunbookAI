import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { mockRouterPush, mockRouterReplace, mockAuth, mockRouter } = vi.hoisted(() => {
  const mockRouterPush = vi.fn();
  const mockRouterReplace = vi.fn();
  const mockAuth = { getSession: vi.fn() };
  return {
    mockRouterPush,
    mockRouterReplace,
    mockAuth,
    mockRouter: { push: mockRouterPush, replace: mockRouterReplace },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
}));

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

vi.mock("@/lib/workspaceResolution", () => ({
  getBackendUrl: () => "http://backend.test",
}));

import InviteTeamPage from "../app/invite-team/page";

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

const emptyList = {
  workspace: { id: "workspace-123", name: "Acme Engineering" },
  invitations: [],
};

describe("InviteTeamPage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.getSession.mockResolvedValue({
      data: { session: { access_token: "owner-token" } },
      error: null,
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", "/invite-team?workspaceId=workspace-123");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/");
  });

  it("allows the Owner to skip invitations and continue to review", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, emptyList));
    render(<InviteTeamPage />);

    expect(await screen.findByText(/Invite your team to Acme Engineering/i)).toBeInTheDocument();
    expect(screen.getByText(/No invitations yet/i)).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: /skip for now/i }));
    expect(mockRouterPush).toHaveBeenCalledWith("/review-workspace?workspaceId=workspace-123");
  });

  it("creates an Admin invitation and exposes a copyable fallback link when email delivery is not configured", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, emptyList))
      .mockResolvedValueOnce(jsonResponse(201, {
        invitation: {
          id: "invitation-1",
          workspaceId: "workspace-123",
          email: "admin@example.com",
          role: "admin",
          status: "pending",
          expiresAt: "2027-01-01T00:00:00.000Z",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
        invitationUrl: "http://localhost:3000/accept-invitation?token=secure-token",
        emailSent: false,
        deliveryMessage: "Invitation saved. Copy the link.",
      }));

    render(<InviteTeamPage />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Work email address"), "admin@example.com");
    await user.selectOptions(screen.getByLabelText("Workspace role"), "admin");
    await user.click(screen.getByRole("button", { name: "Send invitation" }));

    expect(await screen.findByText("Invitation saved. Copy the link.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Invitation link" })).toHaveValue(
      "http://localhost:3000/accept-invitation?token=secure-token",
    );
    expect(screen.getByText("admin@example.com")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://backend.test/api/auth/workspaces/workspace-123/invitations",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer owner-token" }),
        body: JSON.stringify({ email: "admin@example.com", role: "admin" }),
      }),
    );
  });

  it("shows pending invitations and allows the Owner to revoke one", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, {
        workspace: { id: "workspace-123", name: "Acme Engineering" },
        invitations: [{
          id: "invitation-1",
          workspaceId: "workspace-123",
          email: "member@example.com",
          role: "member",
          status: "pending",
          expiresAt: "2027-01-01T00:00:00.000Z",
          createdAt: "2026-12-20T00:00:00.000Z",
        }],
      }))
      .mockResolvedValueOnce(jsonResponse(200, {
        invitation: {
          id: "invitation-1",
          workspaceId: "workspace-123",
          email: "member@example.com",
          role: "member",
          status: "revoked",
          expiresAt: "2027-01-01T00:00:00.000Z",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      }));

    render(<InviteTeamPage />);
    const user = userEvent.setup();

    expect(await screen.findByText("member@example.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke" }));

    await waitFor(() => {
      expect(screen.getByText("revoked")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://backend.test/api/auth/workspaces/workspace-123/invitations/invitation-1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("redirects unauthenticated visitors to sign in", async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });
    render(<InviteTeamPage />);
    await waitFor(() => expect(mockRouterReplace).toHaveBeenCalledWith("/"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
