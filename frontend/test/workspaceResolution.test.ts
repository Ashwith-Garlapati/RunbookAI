/**
 * Workspace resolution module tests.
 *
 * Covers the shared backend `POST /api/auth/resolve-workspaces` client used by
 * both the Slack OIDC callback and the email OTP verification flow.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  resolveWorkspaces,
  routeForResolution,
  getBackendUrl,
} from "../lib/workspaceResolution";
import { jsonResponse, stubFetch } from "./authTestHelpers";

describe("workspaceResolution", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.unstubAllGlobals();
    fetchMock = vi.fn();
    stubFetch(fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("getBackendUrl", () => {
    it("uses the local backend port when no public backend URL is configured", () => {
      vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
      expect(getBackendUrl()).toBe("http://localhost:4000");
    });

    it("uses and normalizes a configured backend URL", () => {
      vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", " https://api.example.test/ ");
      expect(getBackendUrl()).toBe("https://api.example.test");
    });
  });

  describe("resolveWorkspaces", () => {
    it("sends POST with the correct Bearer token and endpoint", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, { workspaces: [], redirectTo: "/workspace-selector" })
      );

      await resolveWorkspaces("my-access-token");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${getBackendUrl()}/api/auth/resolve-workspaces`);
      expect(init.method).toBe("POST");
      expect(init.headers["Authorization"]).toBe("Bearer my-access-token");
      expect(init.headers["Content-Type"]).toBe("application/json");
    });

    it("never sends user IDs, workspace IDs, or credentials in the body", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { workspaces: [] }));

      await resolveWorkspaces("token");

      const [, init] = fetchMock.mock.calls[0];
      const body = JSON.parse(init.body);
      expect(body).toEqual({});
      expect(JSON.stringify(init)).not.toContain("service");
      expect(JSON.stringify(init)).not.toContain("supabaseUserId");
      expect(JSON.stringify(init)).not.toContain("slackTeamId");
    });

    it("returns ok with workspaces and redirectTo on success", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
          redirectTo: "/app",
        })
      );

      const result = await resolveWorkspaces("token");

      expect(result).toEqual({
        kind: "ok",
        workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
        redirectTo: "/app",
      });
    });

    it("returns unauthorized on 401", async () => {
      fetchMock.mockResolvedValue(jsonResponse(401, { error: "unauthorized" }));

      const result = await resolveWorkspaces("expired-token");

      expect(result.kind).toBe("unauthorized");
    });

    it("returns email_unverified on 403", async () => {
      fetchMock.mockResolvedValue(jsonResponse(403, { error: "email_unverified" }));

      const result = await resolveWorkspaces("token");

      expect(result.kind).toBe("email_unverified");
    });

    it("returns temporary on 503 (backend outage / Slack rate limit)", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(503, { error: "temporary_unavailable", message: "please try again" })
      );

      const result = await resolveWorkspaces("token");

      expect(result.kind).toBe("temporary");
    });

    it("returns configuration on 500 (fatal Slack config error)", async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(500, { error: "configuration_error", message: "config issue" })
      );

      const result = await resolveWorkspaces("token");

      expect(result.kind).toBe("configuration");
    });

    it("returns network on fetch rejection (backend outage)", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));

      const result = await resolveWorkspaces("token");

      expect(result.kind).toBe("network");
    });

    it("treats missing workspaces array as empty on success", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));

      const result = await resolveWorkspaces("token");

      expect(result).toEqual({ kind: "ok", workspaces: [], redirectTo: "/workspace-selector" });
    });
  });

  describe("routeForResolution", () => {
    it("routes to /app for a single workspace", () => {
      const route = routeForResolution({
        kind: "ok",
        workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
        redirectTo: "/app",
      });
      expect(route).toBe("/app");
    });

    it("routes to /workspace-selector for multiple workspaces", () => {
      const route = routeForResolution({
        kind: "ok",
        workspaces: [
          { teamId: "T123", teamName: "One", connected: true },
          { teamId: "T456", teamName: "Two", connected: true },
        ],
        redirectTo: "/workspace-selector",
      });
      expect(route).toBe("/workspace-selector");
    });

    it("routes new users to /organization-details when no workspace is eligible", () => {
      const route = routeForResolution({ kind: "ok", workspaces: [], redirectTo: "/workspace-selector" });
      expect(route).toBe("/organization-details");
    });

    it("falls back to workspace count when redirectTo is missing", () => {
      const single = routeForResolution({
        kind: "ok",
        workspaces: [{ teamId: "T123", teamName: "Test", connected: true }],
        redirectTo: "",
      });
      expect(single).toBe("/app");

      const multiple = routeForResolution({
        kind: "ok",
        workspaces: [
          { teamId: "T1", teamName: "A", connected: true },
          { teamId: "T2", teamName: "B", connected: true },
        ],
        redirectTo: "",
      });
      expect(multiple).toBe("/workspace-selector");
    });
  });
});
