/**
 * REST Identity Resolution Middleware
 *
 * This middleware provides a single trusted path for resolving identity from
 * REST API requests. It enforces the trust boundary by only accepting identity
 * headers when the request comes through a verified gateway/proxy OR when
 * explicitly allowed in development/test environments.
 *
 * Canonical identity headers:
 * - x-team-id: Tenant/workspace identifier (TeamId)
 * - x-user-id: User identifier (SlackUserId)
 * - x-correlation-id: Optional correlation ID for request tracing
 *
 * Trust boundary:
 * - In production, identity MUST come from a RestAuthenticator that verifies
 *   a signed gateway identity assertion (see GatewayAssertionAuthenticator.ts).
 * - In development/test, headers are only trusted when ALLOW_DEV_AUTH_HEADERS=true.
 * - The middleware never trusts identity headers unconditionally, and every
 *   identity returned by an authenticator is re-validated before being
 *   attached to the request.
 */

import type { Request, Response, NextFunction } from "express";
import { newCorrelationId, logger } from "../../observability/logger.js";

export interface RequestIdentity {
  teamId: string;
  userId: string;
  correlationId: string;
}

/** REST authenticator port - implemented by gateway/proxy adapter */
export interface RestAuthenticator {
  authenticate(req: Request): Promise<{ teamId: string; userId: string } | null>;
}

/**
 * NotConfiguredRestAuthenticator - stub that throws on use.
 * Used when no authenticator is configured in production.
 */
export class NotConfiguredRestAuthenticator implements RestAuthenticator {
  async authenticate(_req: Request): Promise<null> {
    throw new Error("REST authenticator not configured");
  }
}

/** Extend Express Request with identity */
declare global {
  namespace Express {
    interface Request {
      identity?: RequestIdentity;
    }
  }
}

export interface IdentityMiddlewareOptions {
  /** Header names (can be overridden for different deployment conventions) */
  teamHeader?: string;
  userHeader?: string;
  correlationHeader?: string;

  /** If true, require identity on all routes using this middleware.
   *  If false, identity is optional and routes must check req.identity themselves. */
  required?: boolean;

  /** List of paths that should skip identity requirement even when required=true.
   *  Useful for health checks within the same router. */
  skipPaths?: string[];

  /** If true, log warnings when identity headers are missing or malformed.
   *  Does not affect the response, only observability. */
  logWarnings?: boolean;

  /** Custom REST authenticator for identity resolution.
   *  When set, takes precedence over header-based authentication. */
  authenticator?: RestAuthenticator;
}

/** Default header names per the established contract */
const DEFAULT_TEAM_HEADER = "x-team-id";
const DEFAULT_USER_HEADER = "x-user-id";
const DEFAULT_CORRELATION_HEADER = "x-correlation-id";

/** Validates a header value is non-empty and doesn't contain control characters */
export function isValidIdentityValue(value: string | undefined): value is string {
  if (!value || typeof value !== "string") return false;
  // Reject values with control characters (newlines, tabs, etc.) which could indicate injection
  // Check BEFORE trimming, since trim() removes whitespace including newlines/tabs
  if (/[\x00-\x1F\x7F]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Reject values that are suspiciously long (potential DoS)
  if (trimmed.length > 200) return false;
  return true;
}

/** Backwards-compatible alias for the header validation helper. */
const isValidHeaderValue = isValidIdentityValue;

/**
 * Checks if development auth headers are allowed in current environment.
 * Headers are only trusted when NODE_ENV is "development" or "test" AND
 * ALLOW_DEV_AUTH_HEADERS is exactly "true".
 */
function isDevAuthAllowed(): boolean {
  const nodeEnv = process.env.NODE_ENV;
  const allowDev = process.env.ALLOW_DEV_AUTH_HEADERS;
  const isDevOrTest = nodeEnv === "development" || nodeEnv === "test";
  return isDevOrTest && allowDev === "true";
}

/**
 * Creates the identity resolution middleware.
 *
 * Trust model:
 * - If an authenticator is configured, use it exclusively (ignores headers)
 * - Otherwise, in dev/test with ALLOW_DEV_AUTH_HEADERS=true: trust headers
 * - In all other cases (production without authenticator): reject with 401
 */
export function identityMiddleware(options: IdentityMiddlewareOptions = {}) {
  const {
    teamHeader = DEFAULT_TEAM_HEADER,
    userHeader = DEFAULT_USER_HEADER,
    correlationHeader = DEFAULT_CORRELATION_HEADER,
    required = true,
    skipPaths = [],
    logWarnings = true,
    authenticator,
  } = options;

  return (req: Request, res: Response, next: NextFunction): void => {
    // Skip identity check for configured paths (e.g., health checks)
    if (skipPaths.includes(req.path)) {
      return next();
    }

    // If authenticator is configured, use it exclusively
    if (authenticator) {
      // Async authenticator - handle via promise
      authenticator.authenticate(req)
        .then(identity => {
          if (!identity) {
            if (logWarnings) {
              logger.warn("IdentityMiddleware", "AuthenticatorReturnedNull", {
                path: req.path,
                method: req.method,
              });
            }
            res.status(401).json({
              error: "unauthorized",
              message: "Identity could not be resolved",
            });
            return;
          }

          // Validate the authenticator's identity BEFORE assigning
          // req.identity: missing/empty/malformed/control-character or
          // oversized identifiers are rejected (fail closed), even if a
          // (buggy or compromised) authenticator returned them.
          const teamId = identity.teamId?.trim?.();
          const userId = identity.userId?.trim?.();
          if (
            !isValidIdentityValue(teamId) ||
            !isValidIdentityValue(userId)
          ) {
            if (logWarnings) {
              logger.warn("IdentityMiddleware", "AuthenticatorReturnedInvalidIdentity", {
                path: req.path,
                method: req.method,
                hasTeamId: Boolean(teamId),
                hasUserId: Boolean(userId),
              });
            }
            res.status(401).json({
              error: "unauthorized",
              message: "Identity could not be resolved",
            });
            return;
          }

          const correlationId = isValidIdentityValue(req.header(correlationHeader))
            ? req.header(correlationHeader)!.trim()
            : newCorrelationId();

          req.identity = {
            teamId: teamId,
            userId: userId,
            correlationId,
          };

          next();
        })
        .catch((error) => {
          if (logWarnings) {
            logger.warn("IdentityMiddleware", "AuthenticatorError", {
              path: req.path,
              method: req.method,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          res.status(401).json({
            error: "unauthorized",
            message: "Identity could not be resolved",
          });
        });
      return;
    }

    // No authenticator configured - check if dev auth headers are allowed
    const devAuthAllowed = isDevAuthAllowed();

    if (!devAuthAllowed) {
      // Production mode without authenticator - reject all identity header attempts
      if (req.headers[teamHeader] || req.headers[userHeader]) {
        res.status(401).json({
          error: "unauthorized",
          message: "Identity resolution requires a configured REST authenticator",
        });
        return;
      }

      // No identity provided - reject required routes
      res.status(401).json({
        error: "unauthorized",
        message: "Identity resolution requires a configured REST authenticator",
      });
      return;
    }

    // Dev/test mode with ALLOW_DEV_AUTH_HEADERS=true - trust headers
    const teamId = req.header(teamHeader);
    const userId = req.header(userHeader);
    const incomingCorrelationId = req.header(correlationHeader);

    const hasTeamId = isValidHeaderValue(teamId);
    const hasUserId = isValidHeaderValue(userId);

    // If identity is required, validate both headers are present and valid
    if (required) {
      if (!hasTeamId || !hasUserId) {
        const missing: string[] = [];
        if (!hasTeamId) missing.push(teamHeader);
        if (!hasUserId) missing.push(userHeader);

        if (logWarnings) {
          logger.warn("IdentityMiddleware", "MissingRequiredHeaders", {
            path: req.path,
            method: req.method,
            missing,
            hasTeamId,
            hasUserId,
            // Don't log actual header values in warnings (could be PII or spoofed)
          });
        }

        res.status(401).json({
          error: "unauthorized",
          message: `Missing required identity headers: ${missing.join(", ")}`,
        });
        return;
      }
    }

    // If identity is not required but headers are present, validate them
    if (!required && (teamId !== undefined || userId !== undefined)) {
      if ((teamId !== undefined && !hasTeamId) || (userId !== undefined && !hasUserId)) {
        if (logWarnings) {
          logger.warn("IdentityMiddleware", "MalformedIdentityHeaders", {
            path: req.path,
            method: req.method,
            teamIdProvided: teamId !== undefined,
            userIdProvided: userId !== undefined,
            teamIdValid: hasTeamId,
            userIdValid: hasUserId,
          });
        }

        res.status(400).json({
          error: "bad request",
          message: "Malformed identity headers",
        });
        return;
      }
    }

    // Attach identity to request if we have valid headers
    if (hasTeamId && hasUserId) {
      req.identity = {
        teamId: teamId!.trim(),
        userId: userId!.trim(),
        correlationId: isValidHeaderValue(incomingCorrelationId)
          ? incomingCorrelationId!.trim()
          : newCorrelationId(),
      };
    }

    next();
  };
}

/** Helper to get identity from request (throws if not present) */
export function getRequestIdentity(req: Request): RequestIdentity {
  if (!req.identity) {
    throw Object.assign(new Error("Identity not resolved - middleware not applied or identity missing"), {
      status: 401,
    });
  }
  return req.identity;
}

/** Helper to optionally get identity from request */
export function tryGetRequestIdentity(req: Request): RequestIdentity | undefined {
  return req.identity;
}