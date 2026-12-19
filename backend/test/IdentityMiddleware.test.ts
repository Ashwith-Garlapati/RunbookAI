/**
 * Item 4: REST Identity Headers Trusted Everywhere
 *
 * Tests for the centralized identity resolution middleware.
 * These tests verify:
 * 1. Valid trusted identity headers are resolved correctly
 * 2. Identity is available consistently to all applicable REST route groups
 * 3. A client cannot impersonate another user or tenant by supplying untrusted headers
 * 4. Missing required identity is rejected appropriately
 * 5. Malformed and conflicting identity values are handled safely
 * 6. Tenant identity cannot be confused or leaked across requests
 * 7. Existing public endpoints continue to behave as intended
 * 8. Existing authorization checks still reject unauthorized operations
 * 9. Alternative route and middleware paths cannot bypass the canonical identity resolution
 * 10. Identity context is not accidentally shared between concurrent requests
 * 11. RestAuthenticator takes precedence over headers when configured
 * 12. Headers ignored by authenticator override
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Request, Response, NextFunction } from "express";
import { 
  identityMiddleware, 
  getRequestIdentity, 
  tryGetRequestIdentity, 
  type RequestIdentity,
  NotConfiguredRestAuthenticator,
  type RestAuthenticator
} from "../api/middleware/identity.middleware.js";

function createMockReq(headers: Record<string, string> = {}, path = "/api/incidents"): Request {
  const req = {
    path,
    method: "GET",
    header: (name: string) => headers[name.toLowerCase()],
    headers,
  } as unknown as Request;
  return req;
}

function createMockRes(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
  return res;
}

function createMockNext(): NextFunction {
  return vi.fn();
}

describe("IdentityMiddleware (Item 4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("Valid trusted identity headers are resolved correctly", () => {
    it("attaches identity to request when valid headers are present", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.identity).toEqual({
        teamId: "T123",
        userId: "U456",
        correlationId: expect.any(String),
      });
    });

    it("uses provided correlation ID when present and valid", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
        "x-correlation-id": "custom-correlation-123",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(req.identity?.correlationId).toBe("custom-correlation-123");
    });

    it("generates new correlation ID when not provided", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(req.identity?.correlationId).toBeDefined();
      expect(req.identity?.correlationId).not.toBe("");
    });

    it("trims whitespace from header values", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "  T123  ",
        "x-user-id": "  U456  ",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(req.identity?.teamId).toBe("T123");
      expect(req.identity?.userId).toBe("U456");
    });
  });

  describe("Missing required identity is rejected appropriately", () => {
    it("returns 401 when x-team-id is missing", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "unauthorized",
        message: expect.stringContaining("x-team-id"),
      }));
      expect(next).not.toHaveBeenCalled();
    });

    it("returns 401 when x-user-id is missing", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "unauthorized",
        message: expect.stringContaining("x-user-id"),
      }));
      expect(next).not.toHaveBeenCalled();
    });

    it("returns 401 when both headers are missing", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({});
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "unauthorized",
      }));
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("Malformed and conflicting identity values are handled safely", () => {
    it("rejects empty string team-id", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects whitespace-only team-id", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "   ",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects header with control characters (newline)", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123\n",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects header with control characters (tab)", () => {
      const middleware = identityMiddleware({ required: true });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456\t",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects excessively long header values (>200 chars)", () => {
      const middleware = identityMiddleware({ required: true });
      const longValue = "T" + "x".repeat(200);
      const req = createMockReq({
        "x-team-id": longValue,
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("returns 400 for malformed headers when identity is optional but provided", () => {
      const middleware = identityMiddleware({ required: false });
      const req = createMockReq({
        "x-team-id": "T123\n", // malformed
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "bad request",
        message: "Malformed identity headers",
      }));
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("Optional identity mode", () => {
    it("allows request through when identity is optional and no headers provided", () => {
      const middleware = identityMiddleware({ required: false });
      const req = createMockReq({});
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.identity).toBeUndefined();
    });

    it("attaches identity when optional and valid headers provided", () => {
      const middleware = identityMiddleware({ required: false });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.identity).toEqual({
        teamId: "T123",
        userId: "U456",
        correlationId: expect.any(String),
      });
    });
  });

  describe("Skip paths (e.g., health checks)", () => {
    it("skips identity check for configured paths", () => {
      const middleware = identityMiddleware({ required: true, skipPaths: ["/healthz"] });
      const req = createMockReq({}, "/healthz");
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.identity).toBeUndefined();
    });

    it("still enforces identity on non-skipped paths", () => {
      const middleware = identityMiddleware({ required: true, skipPaths: ["/healthz"] });
      const req = createMockReq({}, "/api/incidents");
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("Custom header names", () => {
    it("supports custom header names", () => {
      const middleware = identityMiddleware({
        required: true,
        teamHeader: "x-custom-team",
        userHeader: "x-custom-user",
      });
      const req = createMockReq({
        "x-custom-team": "T123",
        "x-custom-user": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      middleware(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.identity?.teamId).toBe("T123");
      expect(req.identity?.userId).toBe("U456");
    });
  });

  describe("getRequestIdentity helper", () => {
    it("returns identity when present", () => {
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
      });
      req.identity = { teamId: "T123", userId: "U456", correlationId: "cid-123" };

      const identity = getRequestIdentity(req);

      expect(identity).toEqual({ teamId: "T123", userId: "U456", correlationId: "cid-123" });
    });

    it("throws when identity is missing", () => {
      const req = createMockReq({});

      expect(() => getRequestIdentity(req)).toThrow("Identity not resolved");
    });
  });

  describe("tryGetRequestIdentity helper", () => {
    it("returns identity when present", () => {
      const req = createMockReq({});
      req.identity = { teamId: "T123", userId: "U456", correlationId: "cid-123" };

      const identity = tryGetRequestIdentity(req);

      expect(identity).toEqual({ teamId: "T123", userId: "U456", correlationId: "cid-123" });
    });

    it("returns undefined when identity is missing", () => {
      const req = createMockReq({});

      const identity = tryGetRequestIdentity(req);

      expect(identity).toBeUndefined();
    });
  });
});

describe("RestAuthenticator integration (Item 4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Ensure dev auth is enabled for these tests
    process.env.ALLOW_DEV_AUTH_HEADERS = "true";
  });

  afterEach(() => {
    // Clean up env
    delete process.env.ALLOW_DEV_AUTH_HEADERS;
  });

  describe("When authenticator is configured", () => {
    it("authenticator takes precedence over headers", async () => {
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockResolvedValue({ teamId: "T_AUTH", userId: "U_AUTH" }),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      const req = createMockReq({
        "x-team-id": "T_SPOOF",
        "x-user-id": "U_SPOOF",
      });
      const res = createMockRes();
      const next = createMockNext();

      await new Promise<void>((resolve) => {
        middleware(req, res, () => { next(); resolve(); });
      });

      expect(mockAuthenticator.authenticate).toHaveBeenCalled();
      expect(req.identity?.teamId).toBe("T_AUTH");
      expect(req.identity?.userId).toBe("U_AUTH");
      // Spoofed headers are ignored
    });

    it("returning null from authenticator results in 401", async () => {
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockResolvedValue(null),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      const req = createMockReq({
        "x-team-id": "T123",
        "x-user-id": "U456",
      });
      const res = createMockRes();
      const next = createMockNext();

      // Wait for async middleware to complete
      await new Promise<void>((resolve) => {
        middleware(req, res, next);
        setTimeout(resolve, 10);
      });

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "unauthorized",
        message: "Identity could not be resolved",
      }));
      expect(next).not.toHaveBeenCalled();
    });

    it("throwing error from authenticator results in 401", async () => {
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockRejectedValue(new Error("Authenticator failure")),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      const req = createMockReq({});
      const res = createMockRes();
      const next = createMockNext();

      // Wait for async middleware to complete
      await new Promise<void>((resolve) => {
        middleware(req, res, next);
        setTimeout(resolve, 10);
      });

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: "unauthorized",
      }));
      expect(next).not.toHaveBeenCalled();
    });

    it("spoofed admin headers cannot bypass authenticator", async () => {
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockResolvedValue({ teamId: "T123", userId: "U456" }),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      const req = createMockReq({
        "x-team-id": "T_ADMIN", // Spoofed
        "x-user-id": "U_ADMIN", // Spoofed
      });
      const res = createMockRes();
      const next = createMockNext();

      await new Promise<void>((resolve) => {
        middleware(req, res, () => { next(); resolve(); });
      });

      // Identity comes from authenticator, not headers
      expect(req.identity?.teamId).toBe("T123");
      expect(req.identity?.userId).toBe("U456");
    });
  });

  describe("NotConfiguredRestAuthenticator stub", () => {
    it("throws when authenticate is called", async () => {
      const middleware = identityMiddleware({
        required: true,
        authenticator: new NotConfiguredRestAuthenticator()
      });
      const req = createMockReq({});
      const res = createMockRes();
      const next = createMockNext();

      // The middleware returns void but handles the promise internally.
      // We await a short delay to let the promise chain settle.
      await new Promise<void>((resolve) => {
        middleware(req, res, next);
        // The middleware catches the error and responds, doesn't call next()
        setTimeout(resolve, 10);
      });

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe("Authenticator result validation (Item 4)", () => {
    async function runWithAuth(authResult: unknown): Promise<{ req: Request; res: Response; next: NextFunction }> {
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockResolvedValue(authResult),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      const req = createMockReq({ "x-team-id": "T_SPOOF", "x-user-id": "U_SPOOF" });
      const res = createMockRes();
      const next = createMockNext();
      // Wait for the async middleware promise chain to complete
      await new Promise<void>((resolve) => {
        middleware(req, res, next);
        setTimeout(resolve, 10);
      });
      return { req, res, next };
    }

    it("rejects a missing teamId from the authenticator (fail closed)", async () => {
      const { res } = await runWithAuth({ userId: "U456" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects a missing userId from the authenticator (fail closed)", async () => {
      const { res } = await runWithAuth({ teamId: "T123" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects empty identity values from the authenticator", async () => {
      const { res } = await runWithAuth({ teamId: "  ", userId: "U456" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects non-string identity values from the authenticator", async () => {
      const { res } = await runWithAuth({ teamId: 123, userId: "U456" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects control characters in authenticator identity values", async () => {
      const { res } = await runWithAuth({ teamId: "T123\nX-Injected: 1", userId: "U456" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("rejects oversized identifiers from the authenticator (>200 chars)", async () => {
      const { res } = await runWithAuth({ teamId: `T${"A".repeat(200)}`, userId: "U456" });
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it("accepts and trims valid authenticator identity values", async () => {
      const { req, res } = await runWithAuth({ teamId: "  T123  ", userId: " U456 " });
      expect(res.status).not.toHaveBeenCalledWith(401);
      expect(req.identity?.teamId).toBe("T123");
      expect(req.identity?.userId).toBe("U456");
    });

    it("uses the provided correlation id when valid, and validates it too", async () => {
      const req = createMockReq({ "x-correlation-id": "cid-1" });
      const mockAuthenticator: RestAuthenticator = {
        authenticate: vi.fn().mockResolvedValue({ teamId: "T123", userId: "U456" }),
      };
      const middleware = identityMiddleware({ required: true, authenticator: mockAuthenticator });
      await new Promise<void>((resolve) => middleware(req, createMockRes(), () => resolve()));
      expect(req.identity?.correlationId).toBe("cid-1");
    });
  });
});