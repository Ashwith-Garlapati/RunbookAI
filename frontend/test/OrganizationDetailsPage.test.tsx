import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import OrganizationDetailsPage from "../app/organization-details/page";
import {
  PENDING_WORKSPACE_DETAILS_KEY,
  PENDING_WORKSPACE_ID_KEY,
} from "../lib/workspaceResolution";

const { mockRouterPush, mockRouterReplace } = vi.hoisted(() => ({
  mockRouterPush: vi.fn(),
  mockRouterReplace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    back: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

describe("OrganizationDetailsPage", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("allows the user to enter organization details before Slack authentication", async () => {
    render(<OrganizationDetailsPage />);

    expect(await screen.findByLabelText(/workspace name/i)).toBeInTheDocument();
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves organization details as a session draft and moves to Slack connection without creating a workspace", async () => {
    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    await user.type(screen.getByLabelText(/company website/i), "https://acme.example");
    await user.type(screen.getByLabelText(/^industry/i), "Software");
    await user.selectOptions(screen.getByLabelText(/company size/i), "51-200 employees");
    await user.click(screen.getByRole("button", { name: /continue to slack connection/i }));

    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/connect-workspace");
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_WORKSPACE_ID_KEY)).toBeNull();
    expect(JSON.parse(sessionStorage.getItem(PENDING_WORKSPACE_DETAILS_KEY) ?? "null")).toEqual({
      name: "Acme Engineering",
      slug: "acme-engineering",
      organizationDetails: {
        website: "https://acme.example",
        industry: "Software",
        companySize: "51-200 employees",
      },
    });
  });

  it("restores a previously saved organization draft", async () => {
    sessionStorage.setItem(PENDING_WORKSPACE_DETAILS_KEY, JSON.stringify({
      name: "Northstar Engineering",
      slug: "northstar-engineering",
      organizationDetails: {
        website: "https://northstar.example",
        industry: "Technology",
        companySize: "51-200 employees",
      },
    }));

    render(<OrganizationDetailsPage />);

    expect(await screen.findByLabelText(/workspace name/i)).toHaveValue("Northstar Engineering");
    expect(screen.getByLabelText(/company website/i)).toHaveValue("https://northstar.example");
    expect(screen.getByLabelText(/^industry/i)).toHaveValue("Technology");
    expect(screen.getByLabelText(/company size/i)).toHaveValue("51-200 employees");
  });

  it("validates the workspace slug before saving the draft", async () => {
    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    const slugInput = screen.getByLabelText(/workspace url/i);
    await user.clear(slugInput);
    await user.type(slugInput, "acme--engineering");
    await user.click(screen.getByRole("button", { name: /continue to slack connection/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/lowercase letters or numbers/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_WORKSPACE_DETAILS_KEY)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates the website URL before saving the draft", async () => {
    const user = userEvent.setup();
    render(<OrganizationDetailsPage />);

    await user.type(await screen.findByLabelText(/workspace name/i), "Acme Engineering");
    await user.type(screen.getByLabelText(/company website/i), "javascript:alert(1)");
    await user.click(screen.getByRole("button", { name: /continue to slack connection/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/valid website url/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PENDING_WORKSPACE_DETAILS_KEY)).toBeNull();
  });
});
