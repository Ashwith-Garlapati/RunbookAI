/**
 * Item 4: Production gateway assertion authenticator — unit tests.
 *
 * Covers the verification contract of GatewayAssertionAuthenticator:
 * signature, issuer, audience, expiry/not-before, required claims,
 * ID formats, team authorization claim, and forwarded-header conflicts.
 */

import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import type { Request } from "express";
import {
  GatewayAssertionAuthenticator,
  GatewayAssertionError,
  signGatewayAssertion,
  SLACK_TEAM_ID_PATTERN,
  SLACK_USER_ID_PATTERN,
} from "../api/middleware/GatewayAssertionAuthenticator.js";

const SECRET = "test-gateway-secret-with-sufficient-entropy";
const ISSUER = "runbookai-gateway";
const AUDIENCE = "runbookai-backend";

function makeReq(headers: Record<string, string> = {}): Request {
  return {
    path: "/api/incidents",
    method: "GET",
    header: (name: string) => {
      const key = name.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(headers, key)) return headers[key];
      // Express is case-insensitive for header lookup
      const found = Object.keys(headers).find((k) => k.toLowerCase() === key);
      return found ? headers[found] : undefined;
    },
    headers,
  } as unknown as Request;
}

function makeAuthenticator(overrides: Partial<ConstructorParameters<typeof GatewayAssertionAuthenticator>[0]> = {}) {
  return new GatewayAssertionAuthenticator({
    issuer: ISSUER,
    audience: AUDIENCE,
    secret: SECRET,
    ...overrides,
  });
}

function validClaims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "U456",
    team_id: "T123",
    iat: now,
    exp: now + 300,
    ...overrides,
  } as Parameters<typeof signGatewayAssertion>[0];
}

async function authWith(claims: Record<string, unknown>, secret = SECRET, headers: Record<string, string> = {}) {
  const assertion = signGatewayAssertion(claims as Parameters<typeof signGatewayAssertion>[0], secret);
  return makeAuthenticator().authenticate(makeReq({ "x-gateway-assertion": assertion, ...headers }));
}

async function expectReject(claims: Record<string, unknown>, expectedReason: string, secret = SECRET) {
  const auth = makeAuthenticator();
  let error: unknown;
  try {
    await authWith(claims, secret);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(GatewayAssertionError);
  expect((error as GatewayAssertionError).reason).toBe(expectedReason);
}

describe("GatewayAssertionAuthenticator (Item 4)", () => {
  describe("valid signed gateway identity", () => {
    it("accepts a correctly signed assertion and returns its claims", async () => {
      const identity = await authWith(validClaims());
      expect(identity).toEqual({ teamId: "T123", userId: "U456" });
    });

    it("accepts an Enterprise Grid user id (W…)", async () => {
      const identity = await authWith(validClaims({ sub: "W01234567" }));
      expect(identity?.userId).toBe("W01234567");
    });

    it("accepts an aud array containing the expected audience", async () => {
      const identity = await authWith(validClaims({ aud: ["other", AUDIENCE] }));
      expect(identity?.teamId).toBe("T123");
    });

    it("accepts team membership claim containing the selected team", async () => {
      const identity = await authWith(validClaims({ teams: ["T999", "T123"] }));
      expect(identity?.teamId).toBe("T123");
    });
  });

  describe("missing gateway assertion", () => {
    it("returns null when the assertion header is absent", async () => {
      const identity = await makeAuthenticator().authenticate(makeReq({}));
      expect(identity).toBeNull();
    });

    it("returns null when the assertion header is empty", async () => {
      const identity = await makeAuthenticator().authenticate(makeReq({ "x-gateway-assertion": "   " }));
      expect(identity).toBeNull();
    });
  });

  describe("signature verification", () => {
    it("rejects an assertion signed with the wrong secret", async () => {
      await expectReject(validClaims(), "invalid_signature", "attacker-secret");
    });

    it("rejects a tampered payload (signature computed over different body)", async () => {
      const assertion = signGatewayAssertion(validClaims(), SECRET);
      const [payloadSegment, signatureSegment] = assertion.split(".");
      const forged = `${payloadSegment}x.${signatureSegment}`;
      let error: unknown;
      try {
        await makeAuthenticator().authenticate(makeReq({ "x-gateway-assertion": forged }));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(GatewayAssertionError);
      expect((error as GatewayAssertionError).reason).toBe("invalid_signature");
    });

    it("rejects a malformed assertion (no signature segment)", async () => {
      await expect(makeAuthenticator().authenticate(makeReq({ "x-gateway-assertion": "not-an-assertion" })))
        .rejects.toMatchObject({ reason: "malformed_assertion" });
    });

    it("rejects a payload that is not valid JSON", async () => {
      const payloadSegment = Buffer.from("{not json", "utf8").toString("base64url");
      const sig = createHmac("sha256", SECRET).update(payloadSegment).digest("base64url");
      await expect(
        makeAuthenticator().authenticate(makeReq({ "x-gateway-assertion": `${payloadSegment}.${sig}` })),
      ).rejects.toMatchObject({ reason: "malformed_payload" });
    });

    it("rejects an assertion declaring an unsupported algorithm", async () => {
      await expectReject(validClaims({ alg: "none" }), "unsupported_algorithm");
    });

    it("rejects an oversized assertion", async () => {
      await expectReject(
        validClaims({ jti: "j".repeat(10000) }),
        "assertion_too_large",
      );
    });
  });

  describe("validity period", () => {
    it("rejects an expired assertion", async () => {
      const now = Math.floor(Date.now() / 1000);
      await expectReject(validClaims({ exp: now - 3600 }), "assertion_expired");
    });

    it("rejects an assertion with missing exp", async () => {
      const claims = validClaims();
      delete (claims as Record<string, unknown>).exp;
      await expectReject(claims, "missing_or_invalid_exp");
    });

    it("rejects an assertion that is not yet valid (nbf in the future)", async () => {
      const now = Math.floor(Date.now() / 1000);
      await expectReject(validClaims({ nbf: now + 3600 }), "assertion_not_yet_valid");
    });

    it("rejects an assertion issued in the future", async () => {
      const now = Math.floor(Date.now() / 1000);
      await expectReject(validClaims({ iat: now + 3600 }), "assertion_issued_in_future");
    });

    it("accepts an assertion within the configured clock skew", async () => {
      const now = Math.floor(Date.now() / 1000);
      const auth = makeAuthenticator({ clockSkewSeconds: 60 });
      const assertion = signGatewayAssertion(validClaims({ exp: now - 30 }), SECRET);
      const identity = await auth.authenticate(makeReq({ "x-gateway-assertion": assertion }));
      expect(identity?.teamId).toBe("T123");
    });
  });

  describe("issuer and audience", () => {
    it("rejects an incorrect issuer", async () => {
      await expectReject(validClaims({ iss: "evil-gateway" }), "issuer_mismatch");
    });

    it("rejects a missing issuer", async () => {
      const claims = validClaims();
      delete (claims as Record<string, unknown>).iss;
      await expectReject(claims, "issuer_mismatch");
    });

    it("rejects an incorrect audience", async () => {
      await expectReject(validClaims({ aud: "another-service" }), "audience_mismatch");
    });

    it("rejects a missing audience", async () => {
      const claims = validClaims();
      delete (claims as Record<string, unknown>).aud;
      await expectReject(claims, "audience_mismatch");
    });

    it("rejects when the expected audience is absent from an aud array", async () => {
      await expectReject(validClaims({ aud: ["other", "another"] }), "audience_mismatch");
    });
  });

  describe("user and team claims", () => {
    it("rejects a missing user claim", async () => {
      const claims = validClaims();
      delete (claims as Record<string, unknown>).sub;
      await expectReject(claims, "malformed_user_claim");
    });

    it("rejects a malformed user claim (wrong prefix)", async () => {
      await expectReject(validClaims({ sub: "X456" }), "malformed_user_claim");
    });

    it("rejects a user claim with lowercase characters", async () => {
      await expectReject(validClaims({ sub: "u456" }), "malformed_user_claim");
    });

    it("rejects an oversized user claim", async () => {
      await expectReject(validClaims({ sub: `U${"A".repeat(40)}` }), "malformed_user_claim");
    });

    it("rejects a missing team claim", async () => {
      const claims = validClaims();
      delete (claims as Record<string, unknown>).team_id;
      await expectReject(claims, "malformed_team_claim");
    });

    it("rejects a malformed team claim (wrong prefix)", async () => {
      await expectReject(validClaims({ team_id: "U456" }), "malformed_team_claim");
    });

    it("rejects a team claim with injection characters", async () => {
      await expectReject(validClaims({ team_id: "T123\n" }), "malformed_team_claim");
    });
  });

  describe("team authorization claim", () => {
    it("rejects when the teams claim does not contain the selected team", async () => {
      await expectReject(validClaims({ teams: ["T999", "T888"] }), "team_not_authorized");
    });

    it("rejects a malformed teams claim", async () => {
      await expectReject(validClaims({ teams: "T123" }), "team_not_authorized");
    });
  });

  describe("forwarded identity headers vs signed claims", () => {
    it("rejects a forwarded x-user-id that conflicts with the assertion", async () => {
      const identity = await makeAuthenticator().authenticate(
        makeReq({
          "x-gateway-assertion": signGatewayAssertion(validClaims(), SECRET),
          "x-user-id": "U999", // conflicting
        }),
      ).catch((e: unknown) => e);
      expect(identity).toBeInstanceOf(GatewayAssertionError);
      expect((identity as GatewayAssertionError).reason).toBe("forwarded_user_header_conflict");
    });

    it("rejects a forwarded x-team-id that conflicts with the assertion", async () => {
      let error: unknown;
      try {
        await makeAuthenticator().authenticate(
          makeReq({
            "x-gateway-assertion": signGatewayAssertion(validClaims(), SECRET),
            "x-team-id": "T999", // conflicting
          }),
        );
      } catch (e) {
        error = e;
      }
      expect((error as GatewayAssertionError).reason).toBe("forwarded_team_header_conflict");
    });

    it("accepts forwarded headers that match the signed claims", async () => {
      const identity = await makeAuthenticator().authenticate(
        makeReq({
          "x-gateway-assertion": signGatewayAssertion(validClaims(), SECRET),
          "x-team-id": "T123",
          "x-user-id": "U456",
          "x-correlation-id": "cid-1",
        }),
      );
      expect(identity).toEqual({ teamId: "T123", userId: "U456" });
    });
  });

  describe("ID format patterns", () => {
    it("team pattern accepts canonical Slack team ids", () => {
      expect(SLACK_TEAM_ID_PATTERN.test("T123")).toBe(true);
      expect(SLACK_TEAM_ID_PATTERN.test("T02ABCD1234")).toBe(true);
      expect(SLACK_TEAM_ID_PATTERN.test("t123")).toBe(false);
      expect(SLACK_TEAM_ID_PATTERN.test("U456")).toBe(false);
      expect(SLACK_TEAM_ID_PATTERN.test("T")).toBe(false);
      expect(SLACK_TEAM_ID_PATTERN.test(`T${"A".repeat(40)}`)).toBe(false);
    });

    it("user pattern accepts canonical Slack user ids", () => {
      expect(SLACK_USER_ID_PATTERN.test("U456")).toBe(true);
      expect(SLACK_USER_ID_PATTERN.test("W01234567")).toBe(true);
      expect(SLACK_USER_ID_PATTERN.test("T123")).toBe(false);
      expect(SLACK_USER_ID_PATTERN.test("u456")).toBe(false);
      expect(SLACK_USER_ID_PATTERN.test("U")).toBe(false);
    });
  });

  describe("construction", () => {
    it("requires issuer, audience and secret", () => {
      expect(() => new GatewayAssertionAuthenticator({ issuer: "", audience: "a", secret: "s" })).toThrow("issuer");
      expect(() => new GatewayAssertionAuthenticator({ issuer: "i", audience: "", secret: "s" })).toThrow("audience");
      expect(() => new GatewayAssertionAuthenticator({ issuer: "i", audience: "a", secret: "" })).toThrow("secret");
    });
  });
});
