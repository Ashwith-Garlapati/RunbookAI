/**
 * Production RestAuthenticator — signed gateway identity assertion.
 *
 * Trust model (see docs/deployment/rest-identity-trust-boundary.md):
 *
 *   user → gateway (authenticates the user, verifies team membership)
 *        → strips any client-supplied identity headers
 *        → injects `x-gateway-assertion`: a compact HMAC-SHA256 signed
 *          assertion describing the authenticated (user, team) pair
 *        → backend verifies signature, issuer, audience, validity window,
 *          claim presence and ID formats before trusting identity.
 *
 * The backend NEVER derives identity from x-user-id / x-team-id alone.
 * Those headers remain the canonical request conventions for callers and
 * correlation, but in production they are only accepted when they MATCH
 * the signed assertion (the authenticated claims are authoritative).
 *
 * Assertion format (compact JWS-style, HS256):
 *   <base64url(JSON payload)>.<base64url(HMAC-SHA256(payloadSegment, secret))>
 *
 * Payload claims:
 *   iss      required  expected issuer (gateway identity)
 *   aud      required  expected audience (this backend)
 *   sub      required  authenticated Slack user id  (U…/W…)
 *   team_id  required  selected Slack team id       (T…)
 *   teams    optional  array of team ids the user is authorized for;
 *                      when present, team_id must be a member
 *   iat/nbf/exp        numeric seconds; nbf/exp enforced with clock skew
 *   jti      optional  assertion id (for gateway-side replay tracking)
 *
 * Verification failures throw GatewayAssertionError → the identity
 * middleware responds 401 (fail closed). A missing assertion returns
 * null → also 401.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import type { RestAuthenticator } from "./identity.middleware.js";

/** Canonical assertion header injected by the gateway. */
export const DEFAULT_ASSERTION_HEADER = "x-gateway-assertion";

/** Default tolerance applied to exp/nbf/iat comparisons (seconds). */
export const DEFAULT_CLOCK_SKEW_SECONDS = 30;

/** Upper bound on the raw assertion header to prevent parse-DoS. */
const MAX_ASSERTION_LENGTH = 8192;

/**
 * Slack ID formats confirmed against the domain model (TeamId and
 * SlackUserId branded strings over Slack identifiers):
 * - Team ids:   T followed by 2–31 uppercase alphanumerics
 * - User ids:   U (or W for Enterprise Grid) followed by 2–31 uppercase alphanumerics
 * These bound the 200-character generic limit with domain-accurate rules.
 */
export const SLACK_TEAM_ID_PATTERN = /^T[A-Z0-9]{2,31}$/;
export const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{2,31}$/;

export class GatewayAssertionError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? `Invalid gateway identity assertion: ${reason}`);
    this.name = "GatewayAssertionError";
    this.reason = reason;
  }
}

export interface GatewayAssertionConfig {
  /** Expected `iss` claim — the identity of the issuing gateway. */
  issuer: string;
  /** Expected `aud` claim — this backend's audience identifier. */
  audience: string;
  /** HMAC-SHA256 shared secret (provided via secure configuration). */
  secret: string;
  /** Assertion header name. Default: x-gateway-assertion */
  headerName?: string;
  /** Clock skew tolerance for exp/nbf/iat (seconds). Default: 30 */
  clockSkewSeconds?: number;
}

interface AssertionPayload {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  team_id?: unknown;
  teams?: unknown;
  iat?: unknown;
  nbf?: unknown;
  exp?: unknown;
  jti?: unknown;
  alg?: unknown;
}

function base64UrlDecode(segment: string): Buffer {
  return Buffer.from(segment, "base64url");
}

function secureEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Signs a gateway identity assertion (gateway-side helper).
 * Exported so the gateway implementation and tests mint assertions that
 * match the exact verification contract above.
 */
export function signGatewayAssertion(
  claims: {
    iss: string;
    aud: string;
    sub: string;
    team_id: string;
    teams?: string[];
    iat?: number;
    nbf?: number;
    exp: number;
    jti?: string;
  },
  secret: string,
): string {
  const payloadSegment = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(payloadSegment).digest("base64url");
  return `${payloadSegment}.${signature}`;
}

/**
 * Verifies the assertion envelope (structure + signature + timing) and
 * returns the payload. Claim semantics (iss/aud/user/team) are checked by
 * the authenticator.
 */
function verifyAssertionEnvelope(
  assertion: string,
  secret: string,
  nowMs: number,
  skewSeconds: number,
): AssertionPayload {
  if (assertion.length > MAX_ASSERTION_LENGTH) {
    throw new GatewayAssertionError("assertion_too_large");
  }
  const parts = assertion.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new GatewayAssertionError("malformed_assertion");
  }
  const [payloadSegment, signatureSegment] = parts;
  let payloadBuffer: Buffer;
  let payload: AssertionPayload;
  try {
    payloadBuffer = base64UrlDecode(payloadSegment);
    payload = JSON.parse(payloadBuffer.toString("utf8")) as AssertionPayload;
  } catch {
    throw new GatewayAssertionError("malformed_payload");
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GatewayAssertionError("malformed_payload");
  }
  // Only HS256 exists in this contract; reject anything that claims otherwise.
  if (payload.alg !== undefined && payload.alg !== "HS256") {
    throw new GatewayAssertionError("unsupported_algorithm");
  }

  let expected: Buffer;
  let provided: Buffer;
  try {
    expected = createHmac("sha256", secret).update(payloadSegment).digest();
    provided = base64UrlDecode(signatureSegment);
  } catch {
    throw new GatewayAssertionError("malformed_signature");
  }
  if (!secureEqual(expected, provided)) {
    throw new GatewayAssertionError("invalid_signature");
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (!isFiniteInt(payload.exp)) {
    throw new GatewayAssertionError("missing_or_invalid_exp");
  }
  if (payload.exp < nowSec - skewSeconds) {
    throw new GatewayAssertionError("assertion_expired");
  }
  if (payload.nbf !== undefined) {
    if (!isFiniteInt(payload.nbf)) throw new GatewayAssertionError("invalid_nbf");
    if (payload.nbf > nowSec + skewSeconds) {
      throw new GatewayAssertionError("assertion_not_yet_valid");
    }
  }
  if (payload.iat !== undefined) {
    if (!isFiniteInt(payload.iat)) throw new GatewayAssertionError("invalid_iat");
    if (payload.iat > nowSec + skewSeconds) {
      throw new GatewayAssertionError("assertion_issued_in_future");
    }
  }
  return payload;
}

/**
 * Production REST authenticator backed by a signed gateway identity
 * assertion. Implements the RestAuthenticator port from the identity
 * middleware. Fails closed on every invalid input.
 */
export class GatewayAssertionAuthenticator implements RestAuthenticator {
  private readonly _issuer: string;
  private readonly _audience: string;
  private readonly _secret: string;
  private readonly _headerName: string;
  private readonly _skewSeconds: number;

  constructor(config: GatewayAssertionConfig) {
    if (!config.issuer) throw new Error("GatewayAssertionAuthenticator requires an issuer");
    if (!config.audience) throw new Error("GatewayAssertionAuthenticator requires an audience");
    if (!config.secret) throw new Error("GatewayAssertionAuthenticator requires a secret");
    this._issuer = config.issuer;
    this._audience = config.audience;
    this._secret = config.secret;
    this._headerName = (config.headerName ?? DEFAULT_ASSERTION_HEADER).toLowerCase();
    this._skewSeconds = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  }

  async authenticate(req: Request): Promise<{ teamId: string; userId: string } | null> {
    const assertion = req.header(this._headerName);
    // Missing assertion → 401 via the middleware. Never fall back to headers.
    if (!assertion || !assertion.trim()) return null;

    const payload = verifyAssertionEnvelope(
      assertion.trim(),
      this._secret,
      Date.now(),
      this._skewSeconds,
    );

    // ---- issuer / audience ----
    const iss = asString(payload.iss);
    if (!iss || iss !== this._issuer) {
      throw new GatewayAssertionError("issuer_mismatch");
    }
    const audienceOk =
      asString(payload.aud) === this._audience ||
      (Array.isArray(payload.aud) && payload.aud.includes(this._audience));
    if (!audienceOk) {
      throw new GatewayAssertionError("audience_mismatch");
    }

    // ---- required user and team claims + formats ----
    const sub = asString(payload.sub);
    const teamId = asString(payload.team_id);
    if (!sub || !SLACK_USER_ID_PATTERN.test(sub)) {
      throw new GatewayAssertionError("malformed_user_claim");
    }
    if (!teamId || !SLACK_TEAM_ID_PATTERN.test(teamId)) {
      throw new GatewayAssertionError("malformed_team_claim");
    }

    // ---- user's authorization to operate within the selected team ----
    // The gateway verifies user→team membership before issuing; when the
    // assertion carries the `teams` claim the backend re-checks containment.
    if (payload.teams !== undefined) {
      if (
        !Array.isArray(payload.teams) ||
        !payload.teams.every((t) => typeof t === "string") ||
        !payload.teams.includes(teamId)
      ) {
        throw new GatewayAssertionError("team_not_authorized");
      }
    }

    // ---- forwarded identity headers must match the authenticated claims ----
    // x-team-id / x-user-id stay canonical request conventions; when the
    // client (or a misconfigured gateway) forwards them, they must agree
    // with the signed assertion. The assertion is authoritative.
    const forwardedUser = req.header("x-user-id");
    if (forwardedUser !== undefined && forwardedUser !== sub) {
      throw new GatewayAssertionError("forwarded_user_header_conflict");
    }
    const forwardedTeam = req.header("x-team-id");
    if (forwardedTeam !== undefined && forwardedTeam !== teamId) {
      throw new GatewayAssertionError("forwarded_team_header_conflict");
    }

    return { teamId, userId: sub };
  }
}
