/**
 * Dedicated email OTP verification page tests.
 *
 * Covers verification success/failure states, resend cooldown, change email,
 * missing session handling, backend workspace resolution (Bearer token,
 * no-workspace, multiple-workspace), backend outage, and retry without a new OTP.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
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
  getSession: vi.fn().mockResolvedValue({
    data: {
      session: {
        access_token: "test-access-token",
        user: { id: "supabase-user-123", email: "alex@company.com" },
      },
    },
    error: null,
  }),
};

vi.mock("@/lib/supabase", () => ({
  getSupabaseBrowserClient: () => ({ auth: mockAuth }),
}));

import VerifyEmailPage from "../app/verify-email/page";
import {
  PENDING_EMAIL,
  PENDING_EMAIL_KEY,
  jsonResponse,
} from "./authTestHelpers";

const fetchMock = vi.fn();

/** Reset mocks and re-apply default implementations (clearAllMocks keeps implementations). */
function resetAuthMocks() {
  mockRouterPush.mockReset().mockResolvedValue(undefined);
  mockRouterReplace.mockReset().mockResolvedValue(undefined);
  mockAuth.signInWithOAuth.mockReset().mockResolvedValue({ data: {}, error: null });
  mockAuth.signInWithOtp.mockReset().mockResolvedValue({ data: {}, error: null });
  mockAuth.verifyOtp.mockReset().mockResolvedValue({ data: {}, error: null });
  mockAuth.getSession
    .mockReset()
    .mockResolvedValue({
      data: {
        session: {
          access_token: "test-access-token",
          user: { id: "supabase-user-123", email: PENDING_EMAIL },
        },
      },
      error: null,
    });
}

function seedPendingEmail() {
  sessionStorage.setItem(PENDING_EMAIL_KEY, PENDING_EMAIL);
}

function renderPage() {
  return render(<VerifyEmailPage />);
}

async function enterCode(code: string) {
  const user = userEvent.setup();
  const first = screen.getByLabelText(/digit 1 of 6/i);
  await user.click(first);
  await user.keyboard(code);
  return user;
}

describe("VerifyEmailPage", () => {
  beforeEach(() => {
    resetAuthMocks();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(jsonResponse(200, { workspaces: [], redirectTo: "/workspace-selector" }));
    sessionStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it("displays the pending email from sessionStorage", async () => {
    seedPendingEmail();
    renderPage();

    expect(await screen.findByText(PENDING_EMAIL)).toBeInTheDocument();
  });

  it("redirects to the auth page when no pending email exists", async () => {
    renderPage();

    await waitFor(() => {
      expect(mockRouterReplace).toHaveBeenCalledWith("/");
    });
  });

  it("keeps OTP out of the URL", async () => {
    seedPendingEmail();
    renderPage();

    await enterCode("123456");

    // No navigation inputs are used; OTP lives only in component state
    expect(window.location.search).not.toContain("123456");
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(JSON.stringify(mockRouterPush.mock.calls)).not.toContain("123456");
  });

  it("verifies via Supabase verifyOtp with type email and resolves workspaces with the Bearer token", async () => {
    seedPendingEmail();
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
        redirectTo: "/app",
      })
    );
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    await waitFor(() => {
      expect(mockAuth.verifyOtp).toHaveBeenCalledWith({
        email: PENDING_EMAIL,
        token: "123456",
        type: "email",
      });
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/auth/resolve-workspaces"),
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer test-access-token",
          }),
        })
      );
    });

    // Single workspace — straight to /app
    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/app");
    });
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
  });

  it("supports pasting the complete six-digit code", async () => {
    seedPendingEmail();
    renderPage();

    const first = await screen.findByLabelText(/digit 1 of 6/i);
    fireEvent.paste(first, { clipboardData: { getData: () => "654321" } });

    expect(screen.getByLabelText(/digit 1 of 6/i)).toHaveValue("6");
    expect(screen.getByLabelText(/digit 6 of 6/i)).toHaveValue("1");
  });

  it("shows the invalid-code state on a wrong code", async () => {
    seedPendingEmail();
    mockAuth.verifyOtp.mockResolvedValue({
      data: {},
      error: { message: "Invalid token" },
    });
    renderPage();

    const user = await enterCode("000000");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/invalid code/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("shows the expired-code state when the code has expired", async () => {
    seedPendingEmail();
    mockAuth.verifyOtp.mockResolvedValue({
      data: {},
      error: { message: "Email token expired" },
    });
    renderPage();

    const user = await enterCode("111111");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/expired/i);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("blocks Verify until all six digits are entered", async () => {
    seedPendingEmail();
    renderPage();

    await enterCode("12345");

    expect(screen.getByRole("button", { name: /^verify$/i })).toBeDisabled();
    expect(mockAuth.verifyOtp).not.toHaveBeenCalled();
  });

  it("prevents duplicate verification submissions", async () => {
    seedPendingEmail();
    // Simulate a slow verifyOtp call
    let resolveVerify: (v: unknown) => void = () => {};
    mockAuth.verifyOtp.mockReturnValue(
      new Promise((resolve) => {
        resolveVerify = resolve;
      })
    );
    renderPage();

    const user = await enterCode("123456");
    const verifyBtn = screen.getByRole("button", { name: /^verify$/i });
    await user.click(verifyBtn);

    // Button transitions to the in-flight state
    const verifyingBtn = await screen.findByRole("button", { name: /verifying/i });
    await user.click(verifyingBtn);

    resolveVerify({ data: {}, error: null });

    // Flush the full resolution chain so no async work leaks into other tests
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });

    expect(mockAuth.verifyOtp).toHaveBeenCalledTimes(1);
  });

  it("shows the missing-session state when getSession returns no session", async () => {
    seedPendingEmail();
    mockAuth.verifyOtp.mockResolvedValue({ data: {}, error: null });
    mockAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/session could not be established/i);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("shows the missing-session state when the session has no access token", async () => {
    seedPendingEmail();
    mockAuth.verifyOtp.mockResolvedValue({ data: {}, error: null });
    mockAuth.getSession.mockResolvedValue({
      data: { session: { user: { id: "u1" } } },
      error: null,
    });
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/session could not be established/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes to /workspace-selector when multiple workspaces are eligible", async () => {
    seedPendingEmail();
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        workspaces: [
          { teamId: "T123", teamName: "One", connected: true },
          { teamId: "T456", teamName: "Two", connected: true },
        ],
        redirectTo: "/workspace-selector",
      })
    );
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/workspace-selector");
    });
  });

  it("routes to /organization-details when no workspace is eligible", async () => {
    seedPendingEmail();
    fetchMock.mockResolvedValue(jsonResponse(200, { workspaces: [], redirectTo: "/workspace-selector" }));
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/organization-details");
    });
  });

  it("shows a retryable error and preserves the session on backend outage after verification", async () => {
    seedPendingEmail();
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not reach/i);
    expect(mockRouterPush).not.toHaveBeenCalled();

    // Session preserved — no new OTP was requested
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
    expect(mockAuth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBe(PENDING_EMAIL);

    // Retry affordance is shown
    expect(screen.getByRole("button", { name: /try checking workspaces again/i })).toBeInTheDocument();
  });

  it("shows a retryable error on backend 503 (temporary unavailability)", async () => {
    seedPendingEmail();
    fetchMock.mockResolvedValue(
      jsonResponse(503, { error: "temporary_unavailable", message: "please try again" })
    );
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not verify workspace membership/i);
    expect(screen.getByRole("button", { name: /try checking workspaces again/i })).toBeInTheDocument();
  });

  it("retries workspace resolution without requesting a new OTP", async () => {
    seedPendingEmail();
    // First resolution fails, retry succeeds
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { error: "temporary_unavailable" }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
          redirectTo: "/app",
        })
      );
    renderPage();

    const user = await enterCode("123456");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    await screen.findByRole("button", { name: /try checking workspaces again/i });
    expect(mockAuth.verifyOtp).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /try checking workspaces again/i }));

    await waitFor(() => {
      expect(mockRouterPush).toHaveBeenCalledWith("/app");
    });

    // verifyOtp called exactly once — retry used the preserved session
    expect(mockAuth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, retryInit] = fetchMock.mock.calls[1];
    expect(retryInit.headers["Authorization"]).toBe("Bearer test-access-token");
  });

  it("starts a resend cooldown after a successful resend", async () => {
    seedPendingEmail();
    renderPage();

    const user = userEvent.setup();
    const resendBtn = await screen.findByRole("button", { name: /^resend code$/i });
    await user.click(resendBtn);

    await waitFor(() => {
      expect(mockAuth.signInWithOtp).toHaveBeenCalledWith(
        expect.objectContaining({ email: PENDING_EMAIL })
      );
    });

    expect(await screen.findByText(/resend in \d+s/i)).toBeInTheDocument();
  });

  it("shows a resend error when the resend request fails", async () => {
    seedPendingEmail();
    mockAuth.signInWithOtp.mockResolvedValue({ data: {}, error: { message: "rate limited" } });
    renderPage();

    const user = userEvent.setup();
    const resendBtn = await screen.findByRole("button", { name: /^resend code$/i });
    await user.click(resendBtn);

    expect(await screen.findByRole("alert")).toHaveTextContent(/failed to resend code/i);
    expect(mockAuth.signInWithOtp).toHaveBeenCalledTimes(1);
  });

  it("navigates back to the auth page via Change email and clears the pending email", async () => {
    seedPendingEmail();
    renderPage();

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /change email/i }));

    expect(mockRouterPush).toHaveBeenCalledWith("/");
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull();
  });

  it("never logs the OTP value", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    seedPendingEmail();
    mockAuth.verifyOtp.mockRejectedValue(new Error("boom"));
    renderPage();

    const user = await enterCode("987654");
    await user.click(screen.getByRole("button", { name: /^verify$/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });

    const allLogs = [...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls]
      .flat()
      .map(String)
      .join(" ");
    expect(allLogs).not.toContain("987654");

    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });
});
