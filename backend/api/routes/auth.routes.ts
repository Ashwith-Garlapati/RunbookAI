import { Router, type Request, type Response } from "express";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import InstallationModel from "../../models/Installation.model.js";
import SlackUserWorkspaceMembershipModel from "../../models/SlackUserWorkspaceMembership.model.js";
import { decryptToken } from "../../slack/tokenCrypto.js";
import { getSupabaseSlackIdentity } from "../../slack/supabaseSlackIdentity.js";
import { WebClient } from "@slack/web-api";
import { WorkspaceService } from "../../domains/workspace/WorkspaceService.js";
import { WorkspaceInvitationService } from "../../domains/workspace/WorkspaceInvitationService.js";
import { MongoWorkspaceInvitationRepository } from "../../infrastructure/MongoWorkspaceInvitationRepository.js";
import { WorkspaceInvitationModel } from "../../models/WorkspaceInvitation.model.js";
import { sendWorkspaceInvitationEmail } from "../../integrations/workspaceInvitationEmail.js";
import {
  WorkspaceAccessDeniedError,
  WorkspaceInvitationConflictError,
  WorkspaceInvitationNotFoundError,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
  WorkspaceSlugConflictError,
  WorkspaceValidationError,
} from "../../domains/workspace/WorkspaceErrors.js";
import { MongoWorkspaceRepository } from "../../infrastructure/MongoWorkspaceRepository.js";
import { WorkspaceModel } from "../../models/Workspace.model.js";
import { WorkspaceMembershipModel } from "../../models/WorkspaceMembership.model.js";
import {
  WorkspaceMembershipStatus,
  WorkspaceRole,
  WorkspaceInvitationStatus,
  WorkspaceStatus,
} from "../../domains/workspace/WorkspaceRoles.js";

interface AuthRouteDependencies {
  createSlackInstallLaunchUrl?: (args: {
    workspaceId: string;
    initiatedByUserId: string;
    expectedSlackTeamId?: string;
  }) => Promise<string>;
}

/**
 * Auth routes are PUBLIC — they verify Supabase JWTs per-request instead of
 * relying on the gateway-assertion identity middleware used by /api/incidents.
 */
function createAuthRouter(dependencies: AuthRouteDependencies = {}): Router {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceKey) {
    console.warn("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing — auth routes disabled");
    return Router();
  }

  // Service-role client: NEVER expose this client or key to the frontend.
  const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const router = Router();
  const workspaceService = new WorkspaceService(new MongoWorkspaceRepository());
  const workspaceInvitationService = new WorkspaceInvitationService(new MongoWorkspaceInvitationRepository());

  type SlackDirectoryMember = {
    id: string;
    name: string;
    email: string;
    avatarUrl?: string;
  };
  const slackDirectoryCache = new Map<string, {
    expiresAt: number;
    members: SlackDirectoryMember[];
  }>();
  const SLACK_DIRECTORY_CACHE_TTL_MS = 5 * 60 * 1000;

  /** Verify a Supabase access token and return the user, or null. */
  async function verifyUser(req: Request) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return null;

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user;
  }

  /**
   * Slack API error classification.
   * Returns an object describing the error type for proper handling.
   * If the error already has classification properties (from lookupUserByEmail re-throw),
   * those take precedence.
   */
  function classifySlackError(error: unknown): { code: string; message: string; retryable: boolean; fatal: boolean; retryAfter?: number } {
    const err = error as { 
      data?: { error?: string; retry_after?: number }; 
      message?: string; 
      status?: number; 
      code?: string; 
      retryable?: boolean; 
      fatal?: boolean;
      retryAfter?: number;
      headers?: Record<string, string>;
    };
    
    // If error already has classification properties (from re-throw), use them
    if (err?.code && typeof err.retryable === "boolean" && typeof err.fatal === "boolean") {
      const result: { code: string; message: string; retryable: boolean; fatal: boolean; retryAfter?: number } = {
        code: err.code,
        message: err.message ?? "Slack API error",
        retryable: err.retryable,
        fatal: err.fatal,
      };
      if (err.retryAfter !== undefined) {
        result.retryAfter = err.retryAfter;
      }
      return result;
    }

    const slackError = err?.data?.error;
    const status = err?.status;
    const message = err?.message ?? String(error);

    // users_not_found — user doesn't exist in this workspace
    if (slackError === "users_not_found") {
      return { code: "users_not_found", message: "User not found in workspace", retryable: false, fatal: false };
    }

    // Missing scopes
    if (slackError === "missing_scope" || slackError === "missing_required_scope") {
      return { code: "missing_scope", message: "Bot token lacks required scopes (users:read, users:read.email)", retryable: false, fatal: true };
    }

    // Revoked/invalid token
    if (slackError === "invalid_auth" || slackError === "token_revoked" || slackError === "account_inactive") {
      return { code: "token_revoked", message: "Bot token is invalid or revoked", retryable: false, fatal: true };
    }

    // Rate limit
    if (slackError === "rate_limited" || status === 429) {
      const retryAfter = Number(err?.data?.retry_after) || Number(err?.headers?.["retry-after"]) || 60;
      return { code: "rate_limited", message: "Slack rate limit exceeded", retryable: true, fatal: false, retryAfter };
    }

    // Network/outage
    if (slackError === "service_unavailable" || (status ?? 0) >= 500 || err?.code === "ECONNREFUSED" || err?.code === "ETIMEDOUT") {
      return { code: "slack_outage", message: "Slack API unavailable", retryable: true, fatal: false };
    }

    // Unknown — treat as potentially retryable, never as "no membership"
    return { code: "unknown", message, retryable: true, fatal: false };
  }

  /**
   * Look up a Slack user by email using a bot token.
   * Returns the Slack user if found and active, null if users_not_found,
   * throws for other errors (caller decides retry/fatal handling).
   */
  async function lookupUserByEmail(
    botToken: string,
    email: string,
    expectedTeamId: string
  ): Promise<{ slackUserId: string; teamId: string; isActive: boolean } | null> {
    const client = new WebClient(botToken);

    try {
      const result = await client.users.lookupByEmail({ email });
      if (!result.ok || !result.user) {
        // No user returned — treat as not found
        return null;
      }

      const user = result.user;
      const slackUserId = user?.id;
      const teamId = user?.team_id;

      // Verify the user belongs to the expected team
      if (!slackUserId || !teamId || teamId !== expectedTeamId) {
        console.warn(`Slack user ${slackUserId ?? "unknown"} belongs to team ${teamId ?? "unknown"}, expected ${expectedTeamId}`);
        return null;
      }

      // Verify user is active (not deactivated)
      if (user.deleted === true) {
        return null;
      }

      return {
        slackUserId,
        teamId,
        isActive: true,
      };
    } catch (error: any) {
      const classification = classifySlackError(error);

      if (classification.code === "users_not_found") {
        return null;
      }

      // Re-throw with classification for caller to handle
      throw Object.assign(new Error(classification.message), {
        code: classification.code,
        retryable: classification.retryable,
        fatal: classification.fatal,
        retryAfter: classification.retryAfter,
      });
    }
  }

  /**
   * POST /api/auth/health
   * Liveness for the auth surface (public).
   */
  router.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "runbookai-auth" });
  });

  /**
   * POST /api/auth/create-workspace
   *
   * Creates a RunbookAI workspace for the verified Supabase user. The creator
   * identity is always derived from the verified JWT; a client-supplied user ID
   * is ignored. Workspace + initial OWNER membership are persisted atomically
   * by MongoWorkspaceRepository.
   */
  router.post("/create-workspace", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const body = req.body as Record<string, unknown> | undefined;
      if (
        !body ||
        typeof body.name !== "string" ||
        typeof body.slug !== "string"
      ) {
        return res.status(400).json({
          error: "bad_request",
          message: "Workspace name and URL slug are required",
        });
      }

      const rawDetails = body.organizationDetails;
      if (
        rawDetails !== undefined &&
        (rawDetails === null || typeof rawDetails !== "object" || Array.isArray(rawDetails))
      ) {
        return res.status(400).json({
          error: "bad_request",
          message: "Organization details must be an object",
        });
      }

      const details = (rawDetails ?? {}) as Record<string, unknown>;
      for (const field of ["website", "industry", "companySize"] as const) {
        if (details[field] !== undefined && typeof details[field] !== "string") {
          return res.status(400).json({
            error: "bad_request",
            message: `Organization detail "${field}" must be a string`,
          });
        }
      }

      const workspace = await workspaceService.createWorkspace({
        name: body.name,
        slug: body.slug,
        // The creator is always the verified Supabase user, never request data.
        createdByUserId: user.id,
        organizationDetails: {
          ...(typeof details.website === "string" ? { website: details.website } : {}),
          ...(typeof details.industry === "string" ? { industry: details.industry } : {}),
          ...(typeof details.companySize === "string" ? { companySize: details.companySize } : {}),
        },
      });

      return res.status(201).json({ workspace });
    } catch (error) {
      if (error instanceof WorkspaceValidationError) {
        return res.status(400).json({ error: error.code, message: error.message });
      }
      if (error instanceof WorkspaceSlugConflictError) {
        return res.status(409).json({ error: error.code, message: error.message });
      }
      if (error instanceof WorkspacePersistenceError) {
        return res.status(503).json({ error: error.code, message: error.message });
      }

      console.error("create-workspace error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to create workspace" });
    }
  });

  /**
   * POST /api/auth/workspace-status
   * Slack sign-in: check whether the Slack workspace is connected to RunbookAI
   * and whether this user resolves to a membership. Trust boundary: identity
   * comes from the verified Supabase session, never from the request body.
   */
  router.post("/workspace-status", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      // TEMPORARY, REDACTED DIAGNOSTIC: show the shape Supabase returned
      // without logging tokens, email addresses, provider IDs, or claim values.
      const identities = Array.isArray(user.identities) ? user.identities : [];
      console.info("[AuthDebug] Supabase workspace-status identity shape", {
        identityCount: identities.length,
        providers: identities.map((identity) => identity.provider ?? "unknown"),
        subjectPresent: identities.map((identity) => Boolean(identity.identity_data?.sub)),
        identityDataKeys: identities.map((identity) => Object.keys(identity.identity_data ?? {})),
        customClaimsKeys: identities.map((identity) => {
          const claims = identity.identity_data?.custom_claims;
          return typeof claims === "object" && claims !== null && !Array.isArray(claims)
            ? Object.keys(claims)
            : [];
        }),
        appMetadataProvider: user.app_metadata?.provider ?? null,
        appMetadataProviders: Array.isArray(user.app_metadata?.providers)
          ? user.app_metadata.providers
          : [],
      });

      // Resolve the Slack identity from Supabase's verified provider identity.
      const slackIdentity = getSupabaseSlackIdentity(user);
      console.info("[AuthDebug] Slack identity extraction", {
        found: Boolean(slackIdentity),
        teamIdPresent: Boolean(slackIdentity?.teamId),
        userIdPresent: Boolean(slackIdentity?.userId),
      });
      const slackTeamId = slackIdentity?.teamId;
      const slackUserId = slackIdentity?.userId;

      if (!slackTeamId || !slackUserId) {
        return res.status(400).json({
          error: "slack_identity_missing",
          message: "Session does not carry a Slack identity",
        });
      }

      // Check installation (connected workspace) — service role, backend-only
      const installation = await InstallationModel.findOne({ teamId: slackTeamId }).lean();
      const appInstalled = Boolean(installation?.botToken);
      // An app installation is not the same as a RunbookAI workspace link.
      // First-time RunbookAI users still need to create their canonical
      // workspace, even when the Slack app was previously installed manually.
      const connected = Boolean(appInstalled && installation?.workspaceId);

      return res.status(200).json({
        connected,
        appInstalled,
        linkedWorkspaceId: installation?.workspaceId ?? null,
        teamId: slackTeamId,
        teamName: installation?.teamName ?? slackIdentity?.teamName ?? null,
        redirectTo: connected ? "/workspace-selector" : "/organization-details",
      });
    } catch (err) {
      console.error("workspace-status error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unexpected error" });
    }
  });

  /**
   * POST /api/auth/resolve-workspaces
   * Returns the list of eligible workspaces for the verified user.
   * - Slack OIDC: direct workspace from the verified Slack identity
   * - Email OTP: verified email + Slack users.lookupByEmail against each
   *   connected workspace's bot token (requires users:read + users:read.email)
   *
   * Never grants access based solely on email domain.
   */
  router.post("/resolve-workspaces", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const slackIdentity = getSupabaseSlackIdentity(user);
      const slackTeamId = slackIdentity?.teamId;
      const slackUserId = slackIdentity?.userId;
      const email = user.email ?? "";

      const workspaces: Array<{
        teamId: string;
        teamName: string;
        connected: boolean;
      }> = [];

      // Track errors for partial-failure reporting
      const errors: Array<{ teamId: string; code: string; message: string; retryable: boolean; fatal?: boolean }> = [];

      if (slackTeamId && slackUserId) {
        // Slack OIDC path: user already authenticated with this workspace
        const installation = await InstallationModel.findOne({ teamId: slackTeamId }).lean();
        if (installation?.botToken) {
          // Upsert membership record for future fast-path revalidation
          await SlackUserWorkspaceMembershipModel.findOneAndUpdate(
            { supabaseUserId: user.id, teamId: slackTeamId },
            {
              $set: {
                supabaseUserId: user.id,
                slackUserId,
                teamId: slackTeamId,
                teamName: installation.teamName,
                email: user.email ?? "",
                slackUserActive: true,
                lastRevalidatedAt: new Date(),
              },
            },
            { upsert: true, new: true }
          );

          workspaces.push({
            teamId: installation.teamId,
            teamName: installation.teamName ?? installation.teamId,
            connected: true,
          });
        }
      } else if (email) {
        // Email OTP path: require a verified email
        const emailVerified = user.email_confirmed_at != null;
        if (!emailVerified) {
          return res.status(403).json({
            error: "email_unverified",
            message: "Email must be verified to resolve workspaces",
          });
        }

        // Fetch all connected installations
        const installations = await InstallationModel.find({ botToken: { $exists: true, $ne: null } }).lean();

        for (const inst of installations) {
          if (!inst.botToken) continue;

          try {
            const decryptedToken = decryptToken(inst.botToken);

            // Look up the user by email in this workspace
            const lookup = await lookupUserByEmail(decryptedToken, email, inst.teamId);

            if (lookup) {
              // Membership confirmed — upsert mapping
              await SlackUserWorkspaceMembershipModel.findOneAndUpdate(
                { supabaseUserId: user.id, teamId: inst.teamId },
                {
                  $set: {
                    supabaseUserId: user.id,
                    slackUserId: lookup.slackUserId,
                    teamId: inst.teamId,
                    teamName: inst.teamName,
                    email,
                    slackUserActive: lookup.isActive,
                    lastRevalidatedAt: new Date(),
                  },
                },
                { upsert: true, new: true }
              );

              workspaces.push({
                teamId: inst.teamId,
                teamName: inst.teamName ?? inst.teamId,
                connected: true,
              });
            }
            // If lookup returns null, user not in this workspace — skip silently
          } catch (err: any) {
            const classification = classifySlackError(err);
            if (classification.code === "users_not_found") {
              // Expected — user not in this workspace
              continue;
            }

            // Log and collect error but continue checking other workspaces
            console.error(`Slack lookup failed for team ${inst.teamId}:`, err?.message ?? err);
            errors.push({
              teamId: inst.teamId,
              code: classification.code,
              message: classification.message,
              retryable: classification.retryable,
            });

            // If fatal (missing scope, revoked token), we still continue — other workspaces may work
          }
        }
      }

      // If no workspaces found AND there were fatal errors, surface them
      const hasFatalErrors = errors.some((e) => e.code === "missing_scope" || e.code === "token_revoked");
      const hasRetryableErrors = errors.some((e) => e.retryable);

      if (workspaces.length === 0 && hasFatalErrors) {
        return res.status(500).json({
          error: "configuration_error",
          message: "Workspace configuration issue — contact administrator",
          details: errors.filter((e) => e.fatal).map((e) => ({ teamId: e.teamId, message: e.message })),
        });
      }

      if (workspaces.length === 0 && hasRetryableErrors) {
        return res.status(503).json({
          error: "temporary_unavailable",
          message: "Could not verify workspace membership — please try again",
          details: errors.filter((e) => e.retryable).map((e) => ({ teamId: e.teamId, message: e.message })),
        });
      }

      return res.status(200).json({
        workspaces,
        redirectTo: workspaces.length === 1 ? "/app" : "/workspace-selector",
        partialErrors: errors.length > 0 ? errors : undefined,
      });
    } catch (err) {
      console.error("resolve-workspaces error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unexpected error" });
    }
  });

  /**
   * POST /api/auth/select-workspace
   * Confirms the verified user's membership in the chosen workspace before
   * allowing access. Workspace IDs from the client are never trusted — the
   * server re-verifies eligibility against the membership store and Slack.
   */
  router.post("/select-workspace", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const { teamId } = req.body as { teamId?: string };
      if (!teamId || typeof teamId !== "string") {
        return res.status(400).json({ error: "bad_request", message: "teamId is required" });
      }

      // Verify the workspace exists and is connected
      const installation = await InstallationModel.findOne({ teamId }).lean();
      if (!installation?.botToken) {
        return res.status(404).json({
          error: "workspace_not_connected",
          message: "That workspace is not connected to RunbookAI",
        });
      }

      // Check if we have a cached membership record
      const cachedMembership = await SlackUserWorkspaceMembershipModel.findOne({
        supabaseUserId: user.id,
        teamId,
      }).lean();

      // Derive Slack identity from the verified token claims
      const slackIdentity = getSupabaseSlackIdentity(user);
      const slackTeamId = slackIdentity?.teamId;
      const slackUserId = slackIdentity?.userId;
      const email = user.email ?? "";

      let eligible = false;
      let revalidationNeeded = false;

      if (slackTeamId && slackUserId) {
        // Slack OIDC path: direct team match
        eligible = slackTeamId === teamId;
        if (eligible && cachedMembership) {
          // Update revalidation timestamp
          await SlackUserWorkspaceMembershipModel.updateOne(
            { _id: cachedMembership._id },
            { $set: { lastRevalidatedAt: new Date() } }
          );
        }
      } else if (email && cachedMembership) {
        // Email OTP path: verify cached membership is fresh (within 24h)
        const ageHours = (Date.now() - new Date(cachedMembership.lastRevalidatedAt).getTime()) / (1000 * 60 * 60);
        if (ageHours < 24 && cachedMembership.slackUserActive) {
          eligible = true;
        } else {
          // Revalidate against Slack
          revalidationNeeded = true;
        }
      }

      if (!eligible) {
        // Try live revalidation if we have email and installation
        if (email && installation.botToken) {
          try {
            const decryptedToken = decryptToken(installation.botToken);
            const lookup = await lookupUserByEmail(decryptedToken, email, teamId);

            if (lookup) {
              eligible = true;
              // Upsert fresh membership
              await SlackUserWorkspaceMembershipModel.findOneAndUpdate(
                { supabaseUserId: user.id, teamId },
                {
                  $set: {
                    supabaseUserId: user.id,
                    slackUserId: lookup.slackUserId,
                    teamId,
                    teamName: installation.teamName,
                    email,
                    slackUserActive: lookup.isActive,
                    lastRevalidatedAt: new Date(),
                  },
                },
                { upsert: true, new: true }
              );
            }
          } catch (err: any) {
            const classification = classifySlackError(err);
            if (classification.code === "users_not_found") {
              // Not a member
            } else if (classification.retryable) {
              return res.status(503).json({
                error: "temporary_unavailable",
                message: "Could not verify membership — please try again",
              });
            } else if (classification.fatal) {
              return res.status(500).json({
                error: "configuration_error",
                message: "Workspace configuration issue — contact administrator",
              });
            }
          }
        }
      }

      if (!eligible) {
        return res.status(403).json({
          error: "forbidden",
          message: "You do not have access to this workspace",
        });
      }

      return res.status(200).json({ redirectTo: "/app", teamId: installation.teamId });
    } catch (err) {
      console.error("select-workspace error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unexpected error" });
    }
  });

  /**
   * POST /api/auth/workspace-integration-status
   *
   * Returns the Slack connection attached to a RunbookAI workspace after
   * checking the caller's active workspace membership.
   */
  router.post("/workspace-integration-status", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const { workspaceId } = req.body as { workspaceId?: unknown };
      if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
        return res.status(400).json({ error: "bad_request", message: "workspaceId is required" });
      }

      const normalizedWorkspaceId = workspaceId.trim();
      const workspace = await WorkspaceModel.findOne({
        _id: normalizedWorkspaceId,
        status: WorkspaceStatus.Active,
      }).lean();

      if (!workspace) {
        return res.status(404).json({ error: "workspace_not_found", message: "Workspace not found" });
      }

      const membership = await WorkspaceMembershipModel.findOne({
        workspaceId: normalizedWorkspaceId,
        userId: user.id,
        status: WorkspaceMembershipStatus.Active,
      }).lean();

      if (!membership) {
        return res.status(403).json({ error: "forbidden", message: "You are not a member of this workspace" });
      }

      const slackIdentity = getSupabaseSlackIdentity(user);
      const identitySlackTeamId = slackIdentity?.teamId ?? null;
      const identitySlackTeamName = slackIdentity?.teamName ?? null;

      const workspaceInstallation = await InstallationModel.findOne({
        workspaceId: normalizedWorkspaceId,
      }).lean();

      // Email-authenticated users choose their Slack workspace later in the
      // dedicated installation step. When no Slack OIDC identity is present,
      // report the installation already attached to this RunbookAI workspace.
      const teamInstallation = identitySlackTeamId
        ? workspaceInstallation?.teamId === identitySlackTeamId
          ? workspaceInstallation
          : await InstallationModel.findOne({ teamId: identitySlackTeamId }).lean()
        : workspaceInstallation;

      const slackInstallationConflict = Boolean(
        (teamInstallation?.workspaceId && teamInstallation.workspaceId !== normalizedWorkspaceId) ||
        (identitySlackTeamId &&
          workspaceInstallation?.teamId &&
          workspaceInstallation.teamId !== identitySlackTeamId)
      );

      const slackConnected = Boolean(
        workspaceInstallation?.botToken &&
        (!identitySlackTeamId || workspaceInstallation.teamId === identitySlackTeamId)
      );

      return res.status(200).json({
        workspaceId: normalizedWorkspaceId,
        workspaceName: workspace.name,
        slackConnected,
        slackTeamId: identitySlackTeamId ?? workspaceInstallation?.teamId ?? null,
        slackTeamName:
          teamInstallation?.teamName ??
          identitySlackTeamName ??
          workspaceInstallation?.teamName ??
          null,
        slackAppInstalled: Boolean(teamInstallation?.botToken),
        slackInstallationConflict,
        workspaceRole: membership.role,
      });
    } catch (err) {
      console.error("workspace-integration-status error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unable to load workspace integration status" });
    }
  });

  /**
   * POST /api/auth/slack/link-existing-installation
   *
   * Connects a Slack app installation that already exists in the authenticated
   * user's verified Slack workspace. The client cannot choose the Slack team:
   * it is derived from the Supabase-verified Slack OIDC identity.
   */
  router.post("/slack/link-existing-installation", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const body = req.body as { workspaceId?: unknown } | undefined;
      const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId.trim() : "";
      if (!workspaceId) {
        return res.status(400).json({ error: "bad_request", message: "workspaceId is required" });
      }

      const slackIdentity = getSupabaseSlackIdentity(user);
      const slackTeamId = slackIdentity?.teamId;
      const slackUserId = slackIdentity?.userId;
      if (!slackTeamId || !slackUserId) {
        return res.status(400).json({
          error: "slack_identity_missing",
          message: "Connect your Slack account before linking an existing installation",
        });
      }

      const workspace = await WorkspaceModel.findOne({
        _id: workspaceId,
        status: WorkspaceStatus.Active,
      }).lean();
      if (!workspace) {
        return res.status(404).json({ error: "workspace_not_found", message: "Workspace not found" });
      }

      const membership = await WorkspaceMembershipModel.findOne({
        workspaceId,
        userId: user.id,
        status: WorkspaceMembershipStatus.Active,
        role: { $in: [WorkspaceRole.Owner, WorkspaceRole.Admin] },
      }).lean();
      if (!membership) {
        return res.status(403).json({
          error: "forbidden",
          message: "Only workspace Owners and Admins can connect Slack",
        });
      }

      const installation = await InstallationModel.findOne({ teamId: slackTeamId }).lean();
      if (!installation?.botToken) {
        return res.status(404).json({
          error: "slack_app_not_installed",
          message: "RunbookAI is not installed in your Slack workspace yet",
        });
      }

      if (installation.workspaceId && installation.workspaceId !== workspaceId) {
        return res.status(409).json({
          error: "slack_team_already_linked",
          message: "This Slack workspace is already linked to a different RunbookAI workspace.",
        });
      }

      const workspaceInstallation = await InstallationModel.findOne({ workspaceId }).lean();
      if (workspaceInstallation && workspaceInstallation.teamId !== slackTeamId) {
        return res.status(409).json({
          error: "workspace_slack_already_linked",
          message: "This RunbookAI workspace is already linked to a different Slack workspace.",
        });
      }

      // Atomically claim only an unlinked installation (or accept an existing
      // link to this same workspace). Unique indexes enforce the one-to-one map.
      const linked = await InstallationModel.findOneAndUpdate(
        {
          teamId: slackTeamId,
          botToken: { $exists: true, $ne: null },
          $or: [
            { workspaceId: { $exists: false } },
            { workspaceId: null },
            { workspaceId },
          ],
        },
        { $set: { workspaceId } },
        { new: true, runValidators: true },
      ).lean();

      if (!linked) {
        const latest = await InstallationModel.findOne({ teamId: slackTeamId }).lean();
        return res.status(409).json({
          error: "slack_team_already_linked",
          message: latest?.workspaceId && latest.workspaceId !== workspaceId
            ? "This Slack workspace is already linked to a different RunbookAI workspace."
            : "The Slack installation changed while it was being connected. Please try again.",
        });
      }

      return res.status(200).json({
        connected: true,
        workspaceId,
        teamId: slackTeamId,
        teamName: linked.teamName ?? slackIdentity?.teamName ?? null,
      });
    } catch (error: any) {
      if (error?.code === 11000) {
        return res.status(409).json({
          error: "workspace_slack_already_linked",
          message: "This Slack installation is already linked to another RunbookAI workspace.",
        });
      }
      console.error("link existing Slack installation error:", error);
      return res.status(500).json({
        error: "internal_error",
        message: "Unable to link the existing Slack installation",
      });
    }
  });

  /**
   * POST /api/auth/slack/install-launch
   *
   * Issues a short-lived, single-use backend URL for starting Bolt's standard
   * Slack OAuth install path. The initiating user and workspace are derived
   * from a verified session plus an active Owner/Admin membership check.
   */
  router.post("/slack/install-launch", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const { workspaceId } = req.body as { workspaceId?: unknown };
      if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
        return res.status(400).json({ error: "bad_request", message: "workspaceId is required" });
      }

      const normalizedWorkspaceId = workspaceId.trim();
      const workspace = await WorkspaceModel.findOne({
        _id: normalizedWorkspaceId,
        status: WorkspaceStatus.Active,
      }).lean();

      if (!workspace) {
        return res.status(404).json({ error: "workspace_not_found", message: "Workspace not found" });
      }

      const membership = await WorkspaceMembershipModel.findOne({
        workspaceId: normalizedWorkspaceId,
        userId: user.id,
        status: WorkspaceMembershipStatus.Active,
        role: { $in: [WorkspaceRole.Owner, WorkspaceRole.Admin] },
      }).lean();

      if (!membership) {
        return res.status(403).json({
          error: "forbidden",
          message: "Only workspace Owners and Admins can connect Slack",
        });
      }

      const existingInstallation = await InstallationModel.findOne({
        workspaceId: normalizedWorkspaceId,
      }).lean();

      if (existingInstallation) {
        return res.status(409).json({
          error: "slack_already_linked",
          message: "This RunbookAI workspace is already linked to a Slack workspace",
        });
      }

      // Slack OIDC sign-in identifies the user's Slack workspace. Bind the
      // installation step to that verified team so sign-in and installation
      // cannot accidentally target different workspaces. Email-authenticated
      // users have no Slack team claim and can choose a workspace in OAuth.
      const slackIdentity = getSupabaseSlackIdentity(user);
      const expectedSlackTeamId = slackIdentity?.teamId ?? undefined;

      if (expectedSlackTeamId) {
        const teamInstallation = await InstallationModel.findOne({
          teamId: expectedSlackTeamId,
        }).lean();

        if (
          teamInstallation?.workspaceId &&
          teamInstallation.workspaceId !== normalizedWorkspaceId
        ) {
          return res.status(409).json({
            error: "slack_team_already_linked",
            message: "This Slack workspace is already linked to a different RunbookAI workspace.",
          });
        }
      }

      if (!dependencies.createSlackInstallLaunchUrl) {
        return res.status(503).json({
          error: "slack_oauth_unavailable",
          message: "Slack installation is not configured",
        });
      }

      const installUrl = await dependencies.createSlackInstallLaunchUrl({
        workspaceId: normalizedWorkspaceId,
        initiatedByUserId: user.id,
        ...(expectedSlackTeamId ? { expectedSlackTeamId } : {}),
      });

      return res.status(200).json({ installUrl });
    } catch (err) {
      console.error("slack install launch error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unable to start Slack installation" });
    }
  });

  /**
   * GET /api/auth/workspaces/:workspaceId/slack-members?q=
   * Search the Slack directory for invite suggestions. Only active workspace
   * Owners/Admins can read this directory. Bot credentials remain server-side.
   */
  router.get("/workspaces/:workspaceId/slack-members", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });

      const workspaceId = typeof req.params.workspaceId === "string" ? req.params.workspaceId.trim() : "";
      const rawQuery = req.query.q;
      if (!workspaceId || (rawQuery !== undefined && typeof rawQuery !== "string")) {
        return res.status(400).json({ error: "bad_request", message: "Workspace ID and a valid search query are required" });
      }

      const query = typeof rawQuery === "string" ? rawQuery.trim().toLowerCase() : "";
      if (query.length > 100) {
        return res.status(400).json({ error: "bad_request", message: "Search query must be 100 characters or fewer" });
      }

      // Reuse the invitation service's canonical workspace + Owner/Admin check.
      const invitations = await workspaceInvitationService.listInvitations(workspaceId, user.id);
      if (query.length < 2) {
        return res.status(200).set("Cache-Control", "private, no-store").json({ members: [] });
      }

      const installation = await InstallationModel.findOne({
        workspaceId,
        botToken: { $exists: true, $ne: null },
      }).select("teamId botToken").lean().exec();

      if (!installation?.teamId || !installation.botToken) {
        return res.status(409).json({
          error: "slack_not_connected",
          message: "The Slack app is not connected to this workspace. You can still enter an email manually.",
        });
      }

      let cached = slackDirectoryCache.get(installation.teamId);
      if (!cached || cached.expiresAt <= Date.now()) {
        const slackClient = new WebClient(decryptToken(installation.botToken));
        const authResult = await slackClient.auth.test();
        if (!authResult.ok || authResult.team_id !== installation.teamId) {
          throw Object.assign(new Error("Slack installation does not match the linked workspace"), {
            code: "slack_team_mismatch",
          });
        }

        const members: SlackDirectoryMember[] = [];
        let memberCount = 0;
        let membersWithEmail = 0;
        let cursor: string | undefined;

        do {
          const page = await slackClient.users.list({
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });

          if (!page.ok) {
            throw Object.assign(new Error("Slack users.list request failed"), {
              data: { error: page.error ?? "slack_api_error" },
            });
          }

          for (const member of page.members ?? []) {
            memberCount += 1;
            const flags = member as typeof member & { is_app_user?: boolean };
            const memberId = member.id;
            const email = typeof member.profile?.email === "string"
              ? member.profile.email.trim().toLowerCase()
              : "";
            if (email) membersWithEmail += 1;

            // Invitations require an email address. Exclude deactivated users,
            // bots, and app users from the human teammate picker.
            if (!memberId || !email || member.deleted === true || member.is_bot === true || flags.is_app_user === true) {
              continue;
            }

            const name =
              member.profile?.real_name?.trim() ||
              member.profile?.display_name?.trim() ||
              member.real_name?.trim() ||
              member.name?.trim() ||
              email;
            const avatarUrl = member.profile?.image_48;

            members.push({
              id: memberId,
              name,
              email,
              ...(typeof avatarUrl === "string" && avatarUrl.length > 0 ? { avatarUrl } : {}),
            });
          }

          const nextCursor = page.response_metadata?.next_cursor;
          cursor = typeof nextCursor === "string" && nextCursor.trim().length > 0
            ? nextCursor
            : undefined;
        } while (cursor);

        // Slack may omit profile.email when users:read.email was not granted
        // on an older installation. Do not silently show an empty directory.
        if (memberCount > 0 && membersWithEmail === 0) {
          throw Object.assign(new Error("Slack member email visibility is unavailable"), {
            code: "slack_email_scope_unavailable",
          });
        }

        cached = {
          expiresAt: Date.now() + SLACK_DIRECTORY_CACHE_TTL_MS,
          members,
        };
        slackDirectoryCache.set(installation.teamId, cached);
      }

      // Hide the current inviter, active RunbookAI members already mapped to
      // this Slack workspace, and emails with a live invitation.
      const workspaceMemberships = await WorkspaceMembershipModel.find({
        workspaceId,
        status: WorkspaceMembershipStatus.Active,
      }).select("userId").lean().exec();
      const workspaceUserIds = workspaceMemberships
        .map((membership) => membership.userId)
        .filter((userId): userId is string => typeof userId === "string" && userId.length > 0);

      const linkedWorkspaceUsers = workspaceUserIds.length > 0
        ? await SlackUserWorkspaceMembershipModel.find({
            teamId: installation.teamId,
            supabaseUserId: { $in: workspaceUserIds },
            slackUserActive: true,
          }).select("slackUserId").lean().exec()
        : [];

      const excludedSlackUserIds = new Set(
        linkedWorkspaceUsers
          .map((membership) => membership.slackUserId)
          .filter((slackUserId): slackUserId is string => typeof slackUserId === "string"),
      );
      const currentSlackIdentity = getSupabaseSlackIdentity(user);
      if (currentSlackIdentity?.teamId === installation.teamId) {
        excludedSlackUserIds.add(currentSlackIdentity.userId);
      }

      const excludedEmails = new Set<string>();
      if (typeof user.email === "string" && user.email.trim()) {
        excludedEmails.add(user.email.trim().toLowerCase());
      }
      for (const invitation of invitations) {
        if (
          invitation.status === WorkspaceInvitationStatus.Pending ||
          invitation.status === WorkspaceInvitationStatus.Accepted
        ) {
          excludedEmails.add(invitation.email.trim().toLowerCase());
        }
      }

      const matches = cached.members
        .filter((member) =>
          !excludedSlackUserIds.has(member.id) &&
          !excludedEmails.has(member.email) &&
          (member.name.toLowerCase().includes(query) || member.email.includes(query)),
        )
        .map((member) => ({
          member,
          rank: member.name.toLowerCase().startsWith(query)
            ? 0
            : member.email.startsWith(query)
              ? 1
              : 2,
        }))
        .sort((a, b) => a.rank - b.rank || a.member.name.localeCompare(b.member.name))
        .slice(0, 10)
        .map(({ member }) => member);

      return res.status(200).set("Cache-Control", "private, no-store").json({ members: matches });
    } catch (error) {
      if (error instanceof WorkspaceAccessDeniedError) {
        return res.status(403).json({ error: error.code, message: error.message });
      }
      if (error instanceof WorkspaceNotFoundError) {
        return res.status(404).json({ error: error.code, message: error.message });
      }

      const slackError = error as {
        data?: { error?: string };
        status?: number;
        code?: string;
        headers?: Record<string, string>;
      };
      const slackErrorCode = slackError?.data?.error ?? slackError?.code;

      if (
        slackErrorCode === "missing_scope" ||
        slackErrorCode === "missing_required_scope" ||
        slackErrorCode === "slack_email_scope_unavailable"
      ) {
        return res.status(409).json({
          error: "slack_directory_scope_missing",
          message: "Slack member suggestions need users:read and users:read.email. Reauthorize the RunbookAI Slack app, or enter an email manually.",
        });
      }
      if (
        slackErrorCode === "invalid_auth" ||
        slackErrorCode === "token_revoked" ||
        slackErrorCode === "account_inactive" ||
        slackErrorCode === "slack_team_mismatch"
      ) {
        return res.status(409).json({
          error: "slack_installation_invalid",
          message: "The Slack connection needs to be refreshed. You can still enter an email manually.",
        });
      }
      if (slackError?.status === 429 || slackErrorCode === "ratelimited" || slackErrorCode === "rate_limited") {
        return res.status(429).json({
          error: "slack_rate_limited",
          message: "Slack is rate-limiting directory searches. Please try again shortly or enter an email manually.",
        });
      }

      console.error("Slack member suggestions failed:", slackErrorCode ?? "unknown");
      return res.status(502).json({
        error: "slack_directory_unavailable",
        message: "Slack member suggestions are temporarily unavailable. You can still enter an email manually.",
      });
    }
  });

  /**
   * POST /api/auth/workspaces/:workspaceId/invitations
   * Creates a 7-day Admin/Member invitation. Only Owners/Admins may invite.
   */
  router.post("/workspaces/:workspaceId/invitations", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });

      const workspaceId = typeof req.params.workspaceId === "string" ? req.params.workspaceId.trim() : "";
      const body = req.body as { email?: unknown; role?: unknown } | undefined;
      if (!workspaceId || !body || typeof body.email !== "string") {
        return res.status(400).json({ error: "bad_request", message: "Workspace ID and invitee email are required" });
      }
      if (
        typeof user.email === "string" &&
        user.email.trim().toLowerCase() === body.email.trim().toLowerCase()
      ) {
        return res.status(409).json({
          error: "cannot_invite_self",
          message: "You already belong to this workspace as its creator or current member",
        });
      }

      const result = await workspaceInvitationService.createInvitation({
        workspaceId,
        actorUserId: user.id,
        email: body.email,
        role: body.role,
      });

      const workspace = await WorkspaceModel.findOne({
        _id: workspaceId,
        status: WorkspaceStatus.Active,
      }).select("name").lean().exec();
      if (!workspace) return res.status(404).json({ error: "WORKSPACE_NOT_FOUND", message: "Workspace not found" });

      const frontendUrl = process.env.FRONTEND_URL ?? "http://localhost:3000";
      const invitationUrlObject = new URL("/accept-invitation", frontendUrl);
      invitationUrlObject.searchParams.set("token", result.token);
      const invitationUrl = invitationUrlObject.toString();

      const emailSent = await sendWorkspaceInvitationEmail({
        to: result.invitation.email,
        workspaceName: workspace.name,
        role: result.invitation.role,
        invitationUrl,
      });

      return res.status(201).json({
        invitation: result.invitation,
        invitationUrl,
        emailSent,
        deliveryMessage: emailSent
          ? "Invitation email sent."
          : "Invitation saved. Email delivery is not configured or is temporarily unavailable; copy the invitation link to share it securely.",
      });
    } catch (error) {
      if (error instanceof WorkspaceValidationError) return res.status(400).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceAccessDeniedError) return res.status(403).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceNotFoundError) return res.status(404).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceInvitationConflictError) return res.status(409).json({ error: error.code, message: error.message });
      if (error instanceof WorkspacePersistenceError) return res.status(503).json({ error: error.code, message: error.message });
      console.error("create workspace invitation error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to create invitation" });
    }
  });

  /**
   * GET /api/auth/workspaces/:workspaceId/invitations
   * Returns invitation history without raw invitation tokens or token hashes.
   */
  router.get("/workspaces/:workspaceId/invitations", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });

      const workspaceId = typeof req.params.workspaceId === "string" ? req.params.workspaceId.trim() : "";
      if (!workspaceId) return res.status(400).json({ error: "bad_request", message: "workspaceId is required" });

      const invitations = await workspaceInvitationService.listInvitations(workspaceId, user.id);
      const workspace = await WorkspaceModel.findOne({
        _id: workspaceId,
        status: WorkspaceStatus.Active,
      }).select("name").lean().exec();

      return res.status(200).json({
        workspace: workspace ? { id: workspaceId, name: workspace.name } : null,
        invitations,
      });
    } catch (error) {
      if (error instanceof WorkspaceAccessDeniedError) return res.status(403).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceNotFoundError) return res.status(404).json({ error: error.code, message: error.message });
      console.error("list workspace invitations error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to load invitations" });
    }
  });

  /**
   * DELETE /api/auth/workspaces/:workspaceId/invitations/:invitationId
   * Only an active Owner/Admin may revoke a pending invitation.
   */
  router.delete("/workspaces/:workspaceId/invitations/:invitationId", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });

      const workspaceId = typeof req.params.workspaceId === "string" ? req.params.workspaceId.trim() : "";
      const invitationId = typeof req.params.invitationId === "string" ? req.params.invitationId.trim() : "";
      if (!workspaceId || !invitationId) {
        return res.status(400).json({ error: "bad_request", message: "Workspace and invitation IDs are required" });
      }

      const invitation = await workspaceInvitationService.revokeInvitation(workspaceId, invitationId, user.id);
      return res.status(200).json({ invitation });
    } catch (error) {
      if (error instanceof WorkspaceValidationError) return res.status(400).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceAccessDeniedError) return res.status(403).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceNotFoundError || error instanceof WorkspaceInvitationNotFoundError) {
        return res.status(404).json({ error: error.code, message: error.message });
      }
      if (error instanceof WorkspaceInvitationConflictError) return res.status(409).json({ error: error.code, message: error.message });
      if (error instanceof WorkspacePersistenceError) return res.status(503).json({ error: error.code, message: error.message });
      console.error("revoke workspace invitation error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to revoke invitation" });
    }
  });

  /**
   * POST /api/auth/invitations/preview
   * A bearer invitation URL reveals only its intended email, workspace, role,
   * and expiry. It does not grant workspace access.
   */
  router.post("/invitations/preview", async (req, res) => {
    try {
      const token = (req.body as { token?: unknown } | undefined)?.token;
      if (typeof token !== "string" || token.length < 32 || token.length > 256) {
        return res.status(400).json({ error: "bad_request", message: "A valid invitation token is required" });
      }

      const tokenHash = createHash("sha256").update(token).digest("hex");
      const invitation = await WorkspaceInvitationModel.findOne({
        tokenHash,
        status: WorkspaceInvitationStatus.Pending,
        expiresAt: { $gt: new Date() },
      }).lean().exec();
      if (!invitation) {
        return res.status(404).json({ error: "invitation_not_found", message: "This invitation is invalid, expired, or has already been used" });
      }

      const workspace = await WorkspaceModel.findOne({
        _id: invitation.workspaceId,
        status: WorkspaceStatus.Active,
      }).select("name").lean().exec();
      if (!workspace) {
        return res.status(404).json({ error: "invitation_not_found", message: "This invitation is no longer available" });
      }

      return res.status(200).json({
        email: invitation.email,
        role: invitation.role,
        workspaceId: invitation.workspaceId,
        workspaceName: workspace.name,
        expiresAt: invitation.expiresAt,
      });
    } catch (error) {
      console.error("workspace invitation preview error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to load invitation" });
    }
  });

  /**
   * POST /api/auth/invitations/accept
   * The authenticated account email must exactly match the invitation email.
   * Membership creation/reactivation and invitation consumption are atomic.
   */
  router.post("/invitations/accept", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      if (typeof user.email !== "string" || !user.email.trim()) {
        return res.status(403).json({ error: "email_required", message: "Your authenticated account does not have an email address" });
      }
      if (!user.email_confirmed_at) {
        return res.status(403).json({ error: "email_unverified", message: "Verify your email address before accepting a workspace invitation" });
      }

      const token = (req.body as { token?: unknown } | undefined)?.token;
      if (typeof token !== "string") return res.status(400).json({ error: "bad_request", message: "Invitation token is required" });

      const result = await workspaceInvitationService.acceptInvitation({
        token,
        acceptedByUserId: user.id,
        email: user.email,
      });
      return res.status(200).json({ accepted: true, ...result });
    } catch (error) {
      if (error instanceof WorkspaceValidationError) return res.status(400).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceAccessDeniedError) return res.status(403).json({ error: error.code, message: error.message });
      if (error instanceof WorkspaceInvitationNotFoundError || error instanceof WorkspaceNotFoundError) {
        return res.status(404).json({ error: error.code, message: error.message });
      }
      if (error instanceof WorkspaceInvitationConflictError) return res.status(409).json({ error: error.code, message: error.message });
      if (error instanceof WorkspacePersistenceError) return res.status(503).json({ error: error.code, message: error.message });
      console.error("accept workspace invitation error:", error);
      return res.status(500).json({ error: "internal_error", message: "Unable to accept invitation" });
    }
  });

  /**
   * POST /api/auth/request-access
   * Records an access request for the verified user for the given workspace.
   */
  router.post("/request-access", async (req, res) => {
    try {
      const user = await verifyUser(req);
      if (!user) {
        return res.status(401).json({ error: "unauthorized", message: "Invalid or missing token" });
      }

      const { slackTeamId } = req.body as { slackTeamId?: string | null };

      // An access request is only meaningful if the workspace is known
      if (slackTeamId) {
        const installation = await InstallationModel.findOne({ teamId: slackTeamId }).lean();
        if (!installation) {
          return res.status(404).json({
            error: "workspace_not_found",
            message: "That workspace is not registered with RunbookAI",
          });
        }
      }

      // TODO: persist the access request (email to admin / ticket)
      console.log(`Access request from ${user.email} for team ${slackTeamId ?? "unknown"}`);

      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error("request-access error:", err);
      return res.status(500).json({ error: "internal_error", message: "Unexpected error" });
    }
  });

  return router;
}

export default createAuthRouter;