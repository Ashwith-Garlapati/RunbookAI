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

import OrganizationDetailsPage from "../app/organization-details/page";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

describe("OrganizationDetailsPage", () => {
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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("redirects to sign in when there is no authenticated Supabase session", async () => {
    mockAuth.getSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(<OrganizationDetailsPage />);

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/");
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("submits organization details with the Supabase token and moves to Slack setup", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, {
        workspace: { id: "workspace-123", name: "Acme Engineering", slug: "acme-engineering" },
      }),
    );

    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    await user.type(screen.getByLabelText(/company website/i), "https://acme.example");
    await user.type(screen.getByLabelText(/^industry/i), "Software");
    await user.selectOptions(screen.getByLabelText(/company size/i), "51-200 employees");
    await user.click(screen.getByRole("button", { name: /continue to connect slack/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockRouterPush).toHaveBeenCalledWith("/connect-workspace?workspaceId=workspace-123");
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/api/auth/create-workspace");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer test-access-token");

    const body = JSON.parse(init.body);
    expect(body).toEqual({
      name: "Acme Engineering",
      slug: "acme-engineering",
      organizationDetails: {
        website: "https://acme.example",
        industry: "Software",
        companySize: "51-200 employees",
      },
    });
    expect(body).not.toHaveProperty("createdByUserId");
  });

  it("shows a helpful error when the workspace URL is already taken", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, { error: "WORKSPACE_SLUG_CONFLICT", message: "That workspace URL is already in use" }),
    );

    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    await user.click(screen.getByRole("button", { name: /continue to connect slack/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/url is already in use/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("validates the workspace slug before sending the request", async () => {
    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    const slugInput = screen.getByLabelText(/workspace url/i);
    await user.clear(slugInput);
    await user.type(slugInput, "acme--engineering");
    await user.click(screen.getByRole("button", { name: /continue to connect slack/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/lowercase letters or numbers/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns to sign in when the create-workspace endpoint rejects the session", async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "unauthorized" }));

    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    await user.click(screen.getByRole("button", { name: /continue to connect slack/i }));

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/");
    });
    expect(mockRouterPush).not.toHaveBeenCalled();
  });
});
