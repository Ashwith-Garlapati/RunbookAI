/**
 * Production REST identity configuration — startup fail-closed guard.
 *
 * This is the single place where the production RestAuthenticator is
 * selected. Rules:
 *
 * - Production (NODE_ENV=production) MUST have the signed gateway
 *   assertion authenticator fully configured (issuer + audience + secret).
 *   Startup throws otherwise, so the server can never serve /api routes
 *   without a verifiable identity source.
 * - Production NEVER uses development header authentication, even when
 *   ALLOW_DEV_AUTH_HEADERS=true (the middleware independently refuses to
 *   trust headers outside development/test; this module additionally
 *   refuses to configure it).
 * - Development/test may opt into header authentication by leaving the
 *   gateway variables unset (opt-in remains ALLOW_DEV_AUTH_HEADERS=true,
 *   enforced by the middleware).
 */

import { GatewayAssertionAuthenticator } from "./GatewayAssertionAuthenticator.js";
import type { RestAuthenticator } from "./identity.middleware.js";

export interface GatewayAssertionEnvConfig {
  GATEWAY_ASSERTION_ISSUER?: string;
  GATEWAY_ASSERTION_AUDIENCE?: string;
  GATEWAY_ASSERTION_SECRET?: string;
  GATEWAY_ASSERTION_HEADER?: string;
  GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS?: string;
  NODE_ENV?: string;
}

/**
 * Returns the configured production RestAuthenticator, or null when the
 * deployment is non-production and no authenticator is configured.
 *
 * Throws (fails startup) when:
 * - production lacks any of the required gateway assertion settings; or
 * - the provided settings are incomplete/incorrect in any environment
 *   (partial configuration is treated as misconfiguration, never ignored).
 */
export function createRestAuthenticatorFromEnv(
  env: GatewayAssertionEnvConfig = process.env,
): RestAuthenticator | null {
  const nodeEnv = env.NODE_ENV ?? "";
  const isProduction = nodeEnv === "production";

  const issuer = env.GATEWAY_ASSERTION_ISSUER?.trim() ?? "";
  const audience = env.GATEWAY_ASSERTION_AUDIENCE?.trim() ?? "";
  const secret = env.GATEWAY_ASSERTION_SECRET ?? "";
  const header = env.GATEWAY_ASSERTION_HEADER?.trim() ?? "";
  const skewRaw = env.GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS?.trim() ?? "";

  const anyConfigured = Boolean(issuer || audience || secret || header || skewRaw);

  if (!anyConfigured) {
    if (isProduction) {
      throw new Error(
        "FATAL: no production REST authenticator is configured. " +
          "Set GATEWAY_ASSERTION_ISSUER, GATEWAY_ASSERTION_AUDIENCE and " +
          "GATEWAY_ASSERTION_SECRET to enable the signed gateway identity " +
          "assertion. Development header authentication (ALLOW_DEV_AUTH_HEADERS) " +
          "is never accepted in production.",
      );
    }
    // Non-production: opt-in header auth remains available via the middleware.
    return null;
  }

  // Partial configuration is a misconfiguration in every environment.
  const missing: string[] = [];
  if (!issuer) missing.push("GATEWAY_ASSERTION_ISSUER");
  if (!audience) missing.push("GATEWAY_ASSERTION_AUDIENCE");
  if (!secret) missing.push("GATEWAY_ASSERTION_SECRET");
  if (missing.length > 0) {
    throw new Error(
      `FATAL: incomplete gateway assertion configuration — missing: ${missing.join(", ")}`,
    );
  }
  if (skewRaw && (!/^\d+$/.test(skewRaw) || Number(skewRaw) > 300)) {
    throw new Error(
      "FATAL: GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS must be an integer between 0 and 300",
    );
  }

  return new GatewayAssertionAuthenticator({
    issuer,
    audience,
    secret,
    ...(header ? { headerName: header } : {}),
    ...(skewRaw ? { clockSkewSeconds: Number(skewRaw) } : {}),
  });
}
