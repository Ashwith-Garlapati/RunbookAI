import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import mongoose from "mongoose";
import {
    App,
    ExpressReceiver,
    SocketModeReceiver,
    type Installation,
    type InstallURLOptions,
} from "@slack/bolt";
import { Octokit } from "@octokit/rest";

import InstallationModel from "./models/Installation.model.js";
import { generateRunbookFromPR, type GeneratedPRRunbook } from "./services/aiEngine.js";
import { RunbookModel } from "./models/Runbook.model.js";
import {
    isHotfixPR,
    verifyGitHubSignature,
    extractPRData
} from "./services/githubWebhook.js";
import {
    publishToGitHub,
    postRunbookComment,
    deleteComment,
    postStatusComment,
    isGitHubEnabled
} from "./services/githubPublisher.js";

import { MongoInvestigationRepository } from "./infrastructure/MongoInvestigationRepository.js";
import { MongoTimelineRepository } from "./infrastructure/MongoTimelineRepository.js";
import { InProcessEventBus } from "./infrastructure/InProcessEventBus.js";
import { InvestigationOutboxRelay } from "./infrastructure/InvestigationOutboxRelay.js";
import { InvestigationService } from "./domains/investigation/InvestigationService.js";
import { TimelineService } from "./domains/investigation/TimelineService.js";
import { AuditEventHandler } from "./handlers/AuditEventHandler.js";
import { TimelineHandler } from "./handlers/TimelineHandler.js";
import { LoggingHandler } from "./handlers/LoggingHandler.js";

// Trigger Layer imports
import { TriggerRegistry } from "./domains/trigger/TriggerRegistry.js";
import { TriggerFactory } from "./domains/trigger/TriggerFactory.js";
import { TriggerValidator } from "./domains/trigger/TriggerValidator.js";
import { TriggerDispatcher } from "./domains/trigger/TriggerDispatcher.js";
import { SlackSlashCommandAdapter } from "./domains/trigger/adapters/SlackSlashCommandAdapter.js";
import { SlackShortcutAdapter } from "./domains/trigger/adapters/SlackShortcutAdapter.js";
import { SlackMentionAdapter } from "./domains/trigger/adapters/SlackMentionAdapter.js";
import { registerSlackHandlers } from "./handlers/SlackHandlers.js";
import { MentionIntentDetector } from "./services/MentionIntentDetector.js";
import { QuestionAnsweringService } from "./services/QuestionAnsweringService.js";
import { SlackCardHandler } from "./handlers/SlackCardHandler.js";

// Incident Coordination Layer (deterministic, no AI)
import { IncidentBus } from "./domains/incident/IncidentBus.js";
import { IncidentCoordinator } from "./domains/incident/IncidentCoordinator.js";
import { DefaultMembershipResolver } from "./domains/incident/IncidentRepository.js";
import { MongoIncidentRepository, MongoIdempotencyStore } from "./infrastructure/MongoIncidentRepository.js";
import { IncidentProvisioningWorkflow } from "./domains/incident/IncidentProvisioningWorkflow.js";
import { MongoProvisioningWorkflowRepository, WorkflowModel } from "./infrastructure/MongoProvisioningWorkflowRepository.js";
import { MongoProvisioningLeaseStore } from "./infrastructure/MongoProvisioningLeaseStore.js";
import { ProvisioningLeaseModel } from "./models/ProvisioningLease.model.js";
import { SlackGateway, startRecoveryLoop } from "./slack/SlackGateway.js";
import { registerIncidentSlackHandlers } from "./slack/IncidentSlackHandlers.js";
import { registerSlackEvidenceIngest } from "./slack/slackEvidenceIngest.js";
import { CommonEvidenceStore } from "./services/commonEvidenceStore.js";
import { MongoEvidenceRepository } from "./infrastructure/MongoEvidenceRepository.js";
import { IncidentAuditHandler, IncidentNotifier } from "./handlers/IncidentTimelineHandler.js";
import { createSlackClientProvider } from "./slack/slackClientProvider.js";
import { createIncidentsRouter } from "./api/routes/incidents.routes.js";
import { createTeamConfigRouter } from "./api/routes/teamConfig.routes.js";
import createAuthRouter from "./api/routes/auth.routes.js";
import { identityMiddleware } from "./api/middleware/identity.middleware.js";
import { createRestAuthenticatorFromEnv } from "./api/middleware/identityConfig.js";
import { MongoJobStore } from "./infrastructure/MongoJobStore.js";
import { IncidentJobModel } from "./models/IncidentOps.model.js";
import { runIncidentJob, type IncidentJobOp } from "./slack/incidentJobs.js";
import { startUpdateReminderLoop } from "./slack/updateReminder.js";
import { encryptToken, decryptToken } from "./slack/tokenCrypto.js";
import { createSlackAuthorize } from "./slack/slackAuthorize.js";
import { buildTeamInvitationRedirect } from "./slack/workspaceOnboardingRedirect.js";
import { IncidentModel } from "./models/Incident.model.js";
import { InvestigationModel } from "./models/Investigation.model.js";
import { SlackProcessedEventModel, AuditLogModel } from "./models/IncidentOps.model.js";
import { ExternalIncidentIdentityModel } from "./models/ExternalIncidentIdentity.model.js";
import SlackUserWorkspaceMembershipModel from "./models/SlackUserWorkspaceMembership.model.js";
import { WorkspaceModel } from "./models/Workspace.model.js";
import { WorkspaceMembershipModel } from "./models/WorkspaceMembership.model.js";
import { WorkspaceInvitationModel } from "./models/WorkspaceInvitation.model.js";
import { SlackOAuthStateModel } from "./models/SlackOAuthState.model.js";
import {
    WorkspaceMembershipStatus,
    WorkspaceRole,
    WorkspaceStatus,
} from "./domains/workspace/WorkspaceRoles.js";
import { randomBytes } from "node:crypto";

dotenv.config();

const app = express();

const PORT = process.env.PORT || 3000;

app.use(cors());
app.use((req, res, next) => {
    if (req.path.startsWith("/slack/") || req.path === "/github/webhook") {
        next();
    } else {
        express.json()(req, res, next);
    }
});

app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok", service: "runbookai-backend" });
});

const githubEnabled = isGitHubEnabled();
if (!githubEnabled) {
    console.warn("⚠ GITHUB_TOKEN not set — GitHub webhook flow disabled; running in Slack-only mode");
}

const getOctokit = (): Octokit => {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
        throw new Error("GITHUB_TOKEN is not set — GitHub operations are disabled");
    }
    return new Octokit({ auth: token });
};

const connectDB = async () => {
    await mongoose.connect(process.env.MONGODB_URI || "").then(() => {
        console.log("✓ Mongo Connected");
    }).catch(async (error) => {
        console.log("Failed to connect to MongoDB", error);
        process.exit(1);
    });
}

// Validate required OAuth config at startup (fail fast)
  const requiredOAuthVars = [
    "SLACK_SIGNING_SECRET",
    "SLACK_CLIENT_ID",
    "SLACK_CLIENT_SECRET",
    "SLACK_REDIRECT_URI",
  ];
  const missingOAuth = requiredOAuthVars.filter((v) => !process.env[v]);
  if (missingOAuth.length > 0) {
    console.error("❌ Missing required Slack OAuth environment variables:", missingOAuth.join(", "));
    process.exit(1);
  }

  // TypeScript narrowing after validation
  const slackSigningSecret = process.env.SLACK_SIGNING_SECRET!;
  const slackClientId = process.env.SLACK_CLIENT_ID!;
  const slackClientSecret = process.env.SLACK_CLIENT_SECRET!;
  const slackRedirectUri = process.env.SLACK_REDIRECT_URI!;
  const frontendBaseUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  const backendPublicUrl = process.env.BACKEND_PUBLIC_URL || new URL(slackRedirectUri).origin;

  const slackBotScopes = [
      "channels:history",
      "channels:read",
      "channels:manage",
      "groups:history",
      "groups:read",
      "chat:write",
      "im:write",
      "users:read",
      "pins:write",
      "commands",
      "app_mentions:read",
      "users:read.email",
  ];

  type WorkspaceSlackInstallMetadata = {
      workspaceId: string;
      initiatedByUserId?: string;
      expectedSlackTeamId?: string;
  };

  const parseWorkspaceSlackInstallMetadata = (raw: unknown): WorkspaceSlackInstallMetadata | null => {
      if (typeof raw !== "string" || raw.length === 0) return null;
      try {
          const value = JSON.parse(raw) as Record<string, unknown>;
          if (typeof value.workspaceId !== "string" || value.workspaceId.trim().length === 0) return null;
          if (value.initiatedByUserId !== undefined && typeof value.initiatedByUserId !== "string") return null;
          if (value.expectedSlackTeamId !== undefined && typeof value.expectedSlackTeamId !== "string") return null;
          return {
              workspaceId: value.workspaceId,
              ...(typeof value.initiatedByUserId === "string" ? { initiatedByUserId: value.initiatedByUserId } : {}),
              ...(typeof value.expectedSlackTeamId === "string" && value.expectedSlackTeamId.trim().length > 0
                  ? { expectedSlackTeamId: value.expectedSlackTeamId }
                  : {}),
          };
      } catch {
          return null;
      }
  };

  const redirectSlackSetup = (
      response: import("node:http").ServerResponse,
      workspaceId: string | null,
      result: "connected" | "failed",
  ) => {
      const destination = new URL("/connect-workspace", frontendBaseUrl);
      if (workspaceId) destination.searchParams.set("workspaceId", workspaceId);
      destination.searchParams.set("slackConnection", result);
      response.writeHead(302, { Location: destination.toString() });
      response.end();
  };

  const expressReceiver = new ExpressReceiver({
    signingSecret: slackSigningSecret,
    clientId: slackClientId,
    clientSecret: slackClientSecret,
    // A persisted custom stateStore is configured below, so no fallback
    // signing secret is needed; avoid shipping a hard-coded state secret.
    stateSecret: process.env.SLACK_STATE_SECRET,
    redirectUri: slackRedirectUri,
    installerOptions: {
      // Disable Bolt's generic install URL. All installations must begin from
      // the authenticated, workspace-bound launch route below.
      installPath: "/slack/install-disabled",
      redirectUriPath: "/slack/oauth_redirect",
      stateStore: {
        // Both launch tokens and OAuth state are opaque, short-lived, and
        // single-use. Bolt also sets a cookie so the callback must return to
        // the same browser that initiated the Slack authorization.
        generateStateParam: async (installOptions, now) => {
          const metadata = parseWorkspaceSlackInstallMetadata(installOptions.metadata);
          if (!metadata?.initiatedByUserId) {
            throw new Error("Slack OAuth must be initiated by an authenticated workspace Owner or Admin");
          }

          const state = randomBytes(32).toString("hex");
          await SlackOAuthStateModel.create({
            token: state,
            kind: "oauth_state",
            workspaceId: metadata.workspaceId,
            initiatedByUserId: metadata.initiatedByUserId,
            ...(metadata.expectedSlackTeamId ? { expectedSlackTeamId: metadata.expectedSlackTeamId } : {}),
            installOptions: installOptions as unknown as Record<string, unknown>,
            expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
          });
          return state;
        },
        verifyStateParam: async (now, state) => {
          const record = await SlackOAuthStateModel.findOneAndDelete({
            token: state,
            kind: "oauth_state",
            expiresAt: { $gt: now },
          }).lean().exec();

          if (!record?.installOptions) {
            throw new Error("Slack OAuth state is invalid, expired, or already used");
          }

          return record.installOptions as unknown as InstallURLOptions;
        },
      },
      callbackOptions: {
        // Runs after Slack confirms the install but before the bot token is
        // persisted. Revalidate the original actor and one-to-one association.
        afterInstallation: async (installation, installOptions, _request, response) => {
          const metadata = parseWorkspaceSlackInstallMetadata(installOptions.metadata);
          const teamId = installation.team?.id;

          const reject = (workspaceId: string | null) => {
            redirectSlackSetup(response, workspaceId, "failed");
            return false;
          };

          if (!metadata?.initiatedByUserId || !teamId) return reject(metadata?.workspaceId ?? null);

          // Slack's team parameter is a hint, not a guarantee. The actual team
          // returned by oauth.v2.access must match the authenticated OIDC team.
          if (metadata.expectedSlackTeamId && metadata.expectedSlackTeamId !== teamId) {
            return reject(metadata.workspaceId);
          }

          const [workspace, membership, teamInstallation, workspaceInstallation] = await Promise.all([
            WorkspaceModel.findOne({
              _id: metadata.workspaceId,
              status: WorkspaceStatus.Active,
            }).lean(),
            WorkspaceMembershipModel.findOne({
              workspaceId: metadata.workspaceId,
              userId: metadata.initiatedByUserId,
              status: WorkspaceMembershipStatus.Active,
              role: { $in: [WorkspaceRole.Owner, WorkspaceRole.Admin] },
            }).lean(),
            InstallationModel.findOne({ teamId }).lean(),
            InstallationModel.findOne({ workspaceId: metadata.workspaceId }).lean(),
          ]);

          if (!workspace || !membership) return reject(metadata.workspaceId);

          if (teamInstallation?.workspaceId && teamInstallation.workspaceId !== metadata.workspaceId) {
            return reject(metadata.workspaceId);
          }

          if (workspaceInstallation?.teamId && workspaceInstallation.teamId !== teamId) {
            return reject(metadata.workspaceId);
          }

          return true;
        },
        success: (_installation, installOptions, _request, response) => {
          const metadata = parseWorkspaceSlackInstallMetadata(installOptions.metadata);
          if (!metadata?.workspaceId) {
            console.error("Slack installation succeeded without workspace metadata; returning to connection recovery.");
            redirectSlackSetup(response, null, "failed");
            return;
          }

          // Bolt calls the success callback after the installation store has
          // persisted the OAuth grant. The afterInstallation hook above has
          // already verified the Slack team and active Owner/Admin membership.
          // Send the installer straight to invitations; that page performs its
          // own authenticated workspace-access check before showing controls.
          const destination = buildTeamInvitationRedirect(frontendBaseUrl, metadata.workspaceId);
          console.log(`Slack installation completed for workspace ${metadata.workspaceId}; redirecting to team invitations.`);
          response.writeHead(302, { Location: destination });
          response.end();
        },
        failure: (_error, installOptions, _request, response) => {
          const metadata = parseWorkspaceSlackInstallMetadata(installOptions?.metadata);
          redirectSlackSetup(response, metadata?.workspaceId ?? null, "failed");
        },
      },
    },
    scopes: slackBotScopes,

    installationStore: {

        storeInstallation: async (installation: Installation) => {
            const teamId = installation.team?.id;
            if (!teamId) {
                throw new Error("Missing team id in installation");
            }

            const metadata = parseWorkspaceSlackInstallMetadata(installation.metadata);
            if (metadata?.expectedSlackTeamId && metadata.expectedSlackTeamId !== teamId) {
                throw new Error("Slack authorized a different workspace than the authenticated Slack account");
            }
            const existing = await InstallationModel.findOne({ teamId }).lean();
            const workspaceId = metadata?.workspaceId ?? existing?.workspaceId;

            // New OAuth installs must include the association validated by
            // afterInstallation. Legacy rows can still receive token refreshes.
            if (!existing && !workspaceId) {
                throw new Error("Refusing to persist an unassociated Slack installation");
            }
            if (existing?.workspaceId && workspaceId && existing.workspaceId !== workspaceId) {
                throw new Error("Slack team is already associated with another RunbookAI workspace");
            }

            const filter = workspaceId
                ? {
                    teamId,
                    $or: [
                        { workspaceId },
                        { workspaceId: { $exists: false } },
                        { workspaceId: null },
                    ],
                }
                : { teamId };

            await InstallationModel.findOneAndUpdate(
                filter,
                {
                    $set: {
                        teamId,
                        teamName: installation.team?.name,
                        ...(workspaceId ? { workspaceId } : {}),
                        botToken: installation.bot?.token ? encryptToken(installation.bot.token) : undefined,
                        botUserId: installation.bot?.userId,
                        botId: installation.bot?.id,
                    },
                },
                { upsert: true, returnDocument: "after", runValidators: true }
            );
            console.log(`Slack workspace installed and associated: ${installation.team?.name}`);
        },

        fetchInstallation: async (installQuery) => {
            const teamId = installQuery.teamId;
            if (!teamId) {
                throw new Error("Missing teamId in install query");
            }
            const doc = await InstallationModel.findOne({ teamId });
            if (!doc) {
                throw new Error(`Installation not found for team ${teamId}`);
            }
            return {
                team: {
                    id: doc.teamId,
                    name: doc.teamName
                },
                bot: {
                    token: decryptToken(doc.botToken),
                    userId: doc.botUserId,
                    scopes: [],
                    id: doc.botUserId
                },
                user: { id: '', token: '', scopes: [] },
                ...(doc.workspaceId ? { metadata: JSON.stringify({ workspaceId: doc.workspaceId }) } : {})
            } as unknown as Installation;
        },

        deleteInstallation: async (installQuery) => {
            const teamId = installQuery.teamId;
            if (!teamId) {
                throw new Error("Missing teamId in install query");
            }
            await InstallationModel.deleteOne({
                teamId
            });
            console.log(`Workspace uninstalled: ${installQuery.teamId}`);
        }
    },
});

console.log("✓ ExpressReceiver Initialized (OAuth)");

// ExpressReceiver always serves the OAuth install/callback routes.
// Events arrive via Socket Mode when SLACK_APP_TOKEN is set, otherwise via
// the HTTP receiver (Slack Events API webhook).
// The former unbound install URL is intentionally disabled. All installs
// must be initiated from an authenticated RunbookAI workspace context.
expressReceiver.router.get("/slack/install", (_req, res) => {
    res.status(410).send("Start Slack installation from your RunbookAI workspace setup.");
});

// Authenticated users receive a one-time launch link from /api/auth. Visiting
// it consumes the launch record and invokes Bolt's normal install handler,
// which sets its browser-bound OAuth state cookie before redirecting to Slack.
expressReceiver.router.get("/slack/install/workspace/:token", async (req, res) => {
    try {
        const token = req.params.token;
        const launch = await SlackOAuthStateModel.findOneAndDelete({
            token,
            kind: "install_launch",
            expiresAt: { $gt: new Date() },
        }).lean().exec();

        if (!launch?.workspaceId || !launch.initiatedByUserId) {
            res.status(410).send("This Slack installation link is invalid, expired, or already used.");
            return;
        }

        if (!expressReceiver.installer) {
            res.status(503).send("Slack installation is not configured.");
            return;
        }

        await expressReceiver.installer.handleInstallPath(req, res, undefined, {
            scopes: slackBotScopes,
            ...(launch.expectedSlackTeamId ? { teamId: launch.expectedSlackTeamId } : {}),
            metadata: JSON.stringify({
                workspaceId: launch.workspaceId,
                initiatedByUserId: launch.initiatedByUserId,
                ...(launch.expectedSlackTeamId ? { expectedSlackTeamId: launch.expectedSlackTeamId } : {}),
            }),
            redirectUri: slackRedirectUri,
        });
    } catch (error) {
        console.error("Slack install launch failed:", error);
        if (!res.headersSent) res.status(500).send("Unable to start Slack installation. Return to RunbookAI and try again.");
    }
});

app.use(expressReceiver.app);

const useSocketMode = Boolean(process.env.SLACK_APP_TOKEN);
if (useSocketMode) {
    console.log("✓ Slack Socket Mode enabled (events over WebSocket)");
} else {
    console.warn("⚠ SLACK_APP_TOKEN not set — falling back to HTTP Events API; set it to use Socket Mode");
}

const installationLookup = {
    findByTeam: async (teamId: string) => {
        const doc = await InstallationModel.findOne({ teamId }).lean();
        if (!doc) return null;
        return {
            teamId: doc.teamId,
            teamName: doc.teamName ?? undefined,
            botToken: doc.botToken,
            botUserId: doc.botUserId ?? "",
            botId: doc.botId ?? null,
        };
    },
};

const bolt = useSocketMode
    ? new App({
        receiver: new SocketModeReceiver({ appToken: process.env.SLACK_APP_TOKEN as string }),
        authorize: createSlackAuthorize({
            lookup: installationLookup,
            decrypt: decryptToken,
        }),
    })
    : new App({ receiver: expressReceiver });

// =====================================================================
// Trigger Layer
// =====================================================================
//
// All Slack investigation triggers are registered in handlers/SlackHandlers.ts.
// The Trigger Layer STOPS after InvestigationService.createInvestigation():
//
//   Slack Event → Handler → Registry → Adapter → Factory → Validator → Dispatcher → InvestigationService
//
// Nothing else happens. No AI. No runbook. No Slack thread reading.
// No GitHub publishing. No approval DM.
//
// TODO(Evidence Layer): The next phase owns collecting Slack threads
// (services/slackReader.ts), GitHub context, and other evidence sources
// before invoking the AI Investigation Engine (services/aiEngine.ts).
// Those services are intentionally NOT called from the trigger flow.
//
// TODO(Runbook Phase): Runbook generation, approval DMs, and runbook
// search / github-link / resolve flows belong to later phases and are
// not registered here. There is no /runbook slash command.

const start = async () => {
    await connectDB();

    // ---- Repositories ----
    const investigationRepo = new MongoInvestigationRepository();
    const timelineRepo = new MongoTimelineRepository();

    // ---- Event Bus ----
    const inProcessBus = new InProcessEventBus({ throwOnHandlerError: true });

    const timelineService = new TimelineService(timelineRepo);

    // ---- Event Handlers ----
    const auditHandler = new AuditEventHandler();
    const loggingHandler = new LoggingHandler();
    const timelineHandler = new TimelineHandler(timelineService);

    // Subscribe to the in-process bus
    inProcessBus.subscribe("*", auditHandler);
    inProcessBus.subscribe("*", loggingHandler);
    inProcessBus.subscribe("*", timelineHandler);

    // ---- Outbox Relay ----
    // Repairs the write-then-publish window. A 5s grace window lets the
    // service fast path deliver before the relay claims an event.
    const outboxRelay = new InvestigationOutboxRelay(inProcessBus, investigationRepo, {
      graceMs: 5000,
      maxAttempts: 5,
      intervalMs: 1000,
      batchSize: 25,
      leaseMs: 30_000,
    });

    console.log("✓ Event Bus Initialized");
    console.log("✓ Outbox Relay Initialized");

    // ---- Idempotency store (must be declared early for TriggerDispatcher) ----
    const idempotencyStore = new MongoIdempotencyStore();

    // ---- Investigation Domain ----
    const investigationService = new InvestigationService(
      investigationRepo,
      inProcessBus,
      timelineService,
    );

    console.log("✓ Investigation Domain Initialized");

    // ---- Mention Assistant (intent detection + question answering) ----
    const intentDetector = new MentionIntentDetector();
    const questionService = new QuestionAnsweringService(investigationService);

    console.log("✓ Mention Assistant Initialized");

    // ---- Trigger Layer (initialized once at startup) ----
    const triggerRegistry = new TriggerRegistry();
    triggerRegistry.register(new SlackSlashCommandAdapter());
    triggerRegistry.register(new SlackShortcutAdapter());
    triggerRegistry.register(new SlackMentionAdapter());

    const triggerValidator = new TriggerValidator();
    const triggerFactory = new TriggerFactory(triggerValidator);
    // Pass idempotency store for Slack delivery deduplication
    const triggerDispatcher = new TriggerDispatcher(investigationService, idempotencyStore);

    console.log("✓ Trigger Layer Initialized");

    // ---- TEMPORARY DIAGNOSTIC (remove after shortcut debugging) ----
    // Logs every inbound Slack envelope BEFORE listener matching: type,
    // callback_id, team and user IDs only. Never tokens/secrets/payloads.
    bolt.use(async ({ body, next }) => {
        try {
            const b = body as unknown as {
                type?: unknown;
                callback_id?: unknown;
                team?: { id?: unknown } | unknown;
                team_id?: unknown;
                user?: { id?: unknown } | unknown;
                api_app_id?: unknown;
            };
            const team =
                (typeof b.team === "object" && b.team !== null ? (b.team as { id?: unknown }).id : undefined) ??
                b.team_id;
            const user = typeof b.user === "object" && b.user !== null ? (b.user as { id?: unknown }).id : b.user;
            console.log(
                `[SlackDiag] type=${String(b.type ?? "?")} callback=${String(b.callback_id ?? "-")} ` +
                    `team=${String(team ?? "?")} user=${String(user ?? "?")} app=${String(b.api_app_id ?? "?")}`,
            );
        } catch {
            // Diagnostic must never break event flow.
        }
        await next();
    });

    // ---- Slack Handlers (no business logic; delegates to Trigger Layer) ----
    registerSlackHandlers(bolt, {
        registry: triggerRegistry,
        factory: triggerFactory,
        dispatcher: triggerDispatcher,
        investigationService,
        intentDetector,
        questionService,
    });

    console.log("✓ Slack Handlers Registered");

    // =====================================================================
    // Incident Coordination Layer (deterministic, no AI)
    // =====================================================================
    // These indexes enforce critical identity/idempotency invariants. Do not
    // continue startup if MongoDB cannot create or verify them.
    await IncidentModel.ensureIndexes();
    await InvestigationModel.ensureIndexes();
    await SlackProcessedEventModel.ensureIndexes();
    await AuditLogModel.ensureIndexes().catch((e) => console.warn("Audit index ensure failed:", e));
    await IncidentJobModel.ensureIndexes().catch((e) => console.warn("Job index ensure failed:", e));
    await ExternalIncidentIdentityModel.ensureIndexes();
    await SlackUserWorkspaceMembershipModel.ensureIndexes();
    // Workspace indexes enforce slug, membership, and single-active-Owner invariants.
    await WorkspaceModel.ensureIndexes();
    await WorkspaceMembershipModel.ensureIndexes();
    await WorkspaceInvitationModel.ensureIndexes();
    await InstallationModel.ensureIndexes();
    await SlackOAuthStateModel.ensureIndexes();
    await WorkflowModel.ensureIndexes();
    await ProvisioningLeaseModel.ensureIndexes();

    // Start the outbox relay only after the relay claim index exists.
    outboxRelay.start();

    const incidentRepo = new MongoIncidentRepository();
    const membership = new DefaultMembershipResolver(
        (process.env.INCIDENT_OWNERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        (process.env.INCIDENT_ADMINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    );
    const incidentBus = new IncidentBus();
    const coordinator = new IncidentCoordinator(incidentRepo, incidentBus, idempotencyStore, membership);

    // ---- Incident Provisioning Workflow (unified entry point for all sources) ----
    const workflowRepo = new MongoProvisioningWorkflowRepository();
    const provisioningLeaseStore = new MongoProvisioningLeaseStore();
    const provisioningWorkflow = new IncidentProvisioningWorkflow(
      coordinator,
      investigationService,
      workflowRepo,
      provisioningLeaseStore,
      membership,
    );

    // Per-workspace authorized Slack clients. bolt.client at startup carries
    // no token under Socket Mode (custom authorize), so background and
    // event-driven code must resolve team clients here (not_authed otherwise).
    const slackClients = createSlackClientProvider({
        lookup: installationLookup,
        decrypt: decryptToken,
    });

    const resolveDefaultCommander = async (teamId: string): Promise<string | null> => {
        const doc = await InstallationModel.findOne({ teamId }).lean();
        return doc?.defaultCommanderId ?? doc?.defaultLeadId ?? null;
    };

    // Durable incident jobs: persisted before the first run, replayed on boot.
    const jobStore = new MongoJobStore();
    const incidentJobCtx = { coordinator, clients: slackClients, resolveDefaultCommander, provisioningWorkflow };
    const incidentGateway = new SlackGateway(idempotencyStore, {
        store: jobStore,
        dispatch: (d) => runIncidentJob(incidentJobCtx, { key: d.key, op: d.op as IncidentJobOp, teamId: d.teamId, params: d.params }),
    });

    incidentBus.subscribe("*", new IncidentAuditHandler());
    incidentBus.subscribe("*", new IncidentNotifier(coordinator, slackClients));

    // ---- Investigation incident card (update on resolve, unpin on runbook) ----
    // Event-driven like everything else; resolves its own workspace client
    // per event (the startup-global bolt.client carries no Socket Mode token).
    inProcessBus.subscribe("*", new SlackCardHandler(slackClients, investigationService));
    console.log("✓ Investigation Card Handler Initialized");

    registerIncidentSlackHandlers(bolt, {
        coordinator,
        gateway: incidentGateway,
        jobs: incidentJobCtx,
        membership,
        resolveDefaultCommander,
        provisioningWorkflow,
    });

    // Slack evidence live ingest (same Bolt app, channel-scoped, investigation-gated).
    registerSlackEvidenceIngest(bolt, {
        gateway: incidentGateway,
        coordinator,
        store: new CommonEvidenceStore(new MongoEvidenceRepository()),
        clients: slackClients,
    });

    // =====================================================================
    // REST API Identity Resolution Startup Guard (fail closed)
    // =====================================================================
    // Production identity can ONLY come from a verified source: the signed
    // gateway identity assertion authenticator. Startup fails unless it is
    // fully configured (GATEWAY_ASSERTION_ISSUER / _AUDIENCE / _SECRET).
    // Development header authentication is never accepted in production;
    // outside production it remains opt-in via ALLOW_DEV_AUTH_HEADERS=true
    // (enforced by the identity middleware).
    const restAuthenticator = createRestAuthenticatorFromEnv(process.env);
    if (restAuthenticator) {
      console.log("✓ REST Identity: signed gateway assertion authenticator configured");
    } else {
      console.warn("⚠ REST Identity: no authenticator configured — dev/test header auth only (ALLOW_DEV_AUTH_HEADERS=true, non-production)");
    }

    // Apply centralized identity middleware to REST API routes.
    // With the authenticator present it resolves identity exclusively from
    // the signed assertion (x-user-id / x-team-id / x-correlation-id remain
    // the canonical request conventions; forwarded identity headers must
    // match the authenticated claims).
    // /healthz is intentionally public and not under /api, so it's not affected.
    const identity = identityMiddleware({
      required: true,
      ...(restAuthenticator ? { authenticator: restAuthenticator } : {}),
    });

    app.use("/api/incidents", identity, createIncidentsRouter({
      coordinator,
      provisioningWorkflow,
      getSlackClient: async (teamId) => (await slackClients.forTeam(teamId)) as unknown as import("./slack/SlackChannelManager.js").ChannelClientLike,
    }));
    app.use("/api/team", identity, createTeamConfigRouter({ membership }));

    // Public auth surface — verifies Supabase JWTs per-request (no gateway middleware)
    app.use("/api/auth", createAuthRouter({
      createSlackInstallLaunchUrl: async ({ workspaceId, initiatedByUserId, expectedSlackTeamId }) => {
        const token = randomBytes(32).toString("hex");
        await SlackOAuthStateModel.create({
          token,
          kind: "install_launch",
          workspaceId,
          initiatedByUserId,
          ...(expectedSlackTeamId ? { expectedSlackTeamId } : {}),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        });

        return new URL(
          `/slack/install/workspace/${token}`,
          backendPublicUrl,
        ).toString();
      },
    }));

    // Crash recovery BEFORE accepting traffic: reclaim the previous
    // process's leases immediately, then sweep periodically for jobs
    // rescheduled with a future notBefore or orphaned by later crashes.
    // Handlers stay idempotent so replays converge.
    await incidentGateway.recover({ reclaimLeased: true }).catch((e) => {
        console.warn("Job recovery failed:", e instanceof Error ? e.message : String(e));
    });
    console.log("✓ Incident Job Recovery Complete");
    startRecoveryLoop(incidentGateway);

    startUpdateReminderLoop({
      incidentRepo,
      listTeams: async () => {
        const docs = await InstallationModel.find({}).select("teamId").lean();
        return docs.map((d) => d.teamId);
      },
      clients: slackClients,
    });
    console.log("✓ Update Reminders Started");

    console.log("✓ Incident Coordination Layer Initialized");

    // =====================================================================
    // GitHub Webhook (hotfix PR runbooks - standalone legacy flow)
    // =====================================================================
    app.post("/github/webhook", express.raw({ type: "application/json" }), async (req, res) => {

        const signature = req.headers["x-hub-signature-256"] as string;
        if (!signature) { res.status(401).send("Unauthorized"); return; }

        const isValid = verifyGitHubSignature(req.body.toString(), signature);
        if (!isValid) { res.status(401).send("Unauthorized"); return; }

        let payload;
        try {
            payload = JSON.parse(req.body.toString());
        } catch (e) {
            res.status(400).send("Bad Request");
            return;
        }

        const event = req.headers["x-github-event"];
        console.log(`📦 GitHub event received: ${event}`);

        if (!githubEnabled) {
            console.log("GitHub flow disabled (no GITHUB_TOKEN) — skipping");
            res.status(200).send("OK");
            return;
        }

        if (event === "issue_comment" && payload.action === "created") {
            const commentBody = payload.comment?.body?.trim().toLowerCase();
            const commenter = payload.comment?.user?.login;
            const prNumber = payload.issue?.number;
            const repoOwner = payload.repository?.owner?.login;
            const repoName = payload.repository?.name;

            if (commentBody !== "approve" && commentBody !== "reject") {
                res.status(200).send("OK");
                return;
            }

            if (payload.comment?.user?.type === "Bot") {
                res.status(200).send("OK");
                return;
            }

            res.status(200).send("OK");

            try {
                const comments = await getOctokit().issues.listComments({
                    owner: repoOwner,
                    repo: repoName,
                    issue_number: prNumber,
                    per_page: 100
                });

                const runbookComment = comments.data.find(c =>
                    c.body?.includes("<!--RUNBOOK_DATA:")
                );

                if (!runbookComment) {
                    console.log(`No RunbookAI comment found on PR #${prNumber}`);
                    return;
                }

                const match = runbookComment.body?.match(/<!--RUNBOOK_DATA:(.*?)-->/s);
                if (!match) {
                    console.log("Could not extract runbook data");
                    return;
                }

                const runbook = JSON.parse(match[1] ?? "{}") as GeneratedPRRunbook;
                if (!runbook.title || !runbook.severity) {
                    console.log("Invalid runbook data extracted");
                    return;
                }
                console.log(`Extracted runbook: ${runbook.title}`);

                if (commentBody === "approve") {
                    console.log(`✅ ${commenter} approved the runbook`);

                    // Look up the Slack team linked to this GitHub org
                    const linkedInstallation = repoOwner ? await InstallationModel.findOne({
                        githubOrgs: repoOwner.toLowerCase()
                    }) : null;
                    const teamId = linkedInstallation?.teamId;
                    if (!teamId) {
                        console.log(`⚠️ No Slack workspace linked to GitHub org "${repoOwner}" — runbook will not be searchable via Slack`);
                    }

                    await RunbookModel.create({
                        ...(teamId ? { teamId } : {}),
                        title: runbook.title,
                        severity: runbook.severity,
                        overview: runbook.overview,
                        rootCause: runbook.rootCause,
                        actionsTaken: runbook.actionsTaken,
                        preventionSteps: runbook.preventionSteps,
                        keyEvents: runbook.keyEvents || [],
                        owner: runbook.owner,
                        approvedBy: commenter,
                        source: "github_pr"
                    });
                    console.log("💾 Saved to MongoDB");

                    let githubUrl = null;
                    try {
                        githubUrl = await publishToGitHub(runbook, commenter, repoOwner, repoName);
                        console.log("🐙 Published to GitHub:", githubUrl);
                    } catch (error) {
                        console.error("GitHub publish failed:", error);
                    }

                    await postStatusComment(
                        prNumber, "approved",
                        runbook.title, githubUrl,
                        repoOwner, repoName
                    );

                } else if (commentBody === "reject") {
                    console.log(`❌ ${commenter} rejected the runbook`);

                    await postStatusComment(
                        prNumber, "rejected",
                        runbook.title, null,
                        repoOwner, repoName
                    );
                }

                await deleteComment(runbookComment.id, repoOwner, repoName);

            } catch (error) {
                console.error("Error processing comment:", error);
            }

            return;
        }

        if (event !== "pull_request" || payload.action !== "closed" || !payload.pull_request?.merged) {
            res.status(200).send("OK");
            return;
        }

        console.log(`PR merged: "${payload.pull_request.title}"`);

        const prData = extractPRData(payload);

        if (!isHotfixPR(prData)) {
            console.log("PR is not a hotfix — skipping");
            res.status(200).send("OK");
            return;
        }

        console.log("Hotfix PR detected — generating runbook...");
        res.status(200).send("OK");

        try {
            const runbook = await generateRunbookFromPR(prData);

            if (!runbook) {
                console.log("Failed to generate runbook from PR");
                return;
            }

            console.log("Runbook generated from PR:", runbook.title);

            // ✅ CHANGED — post as PR comment instead of Slack DM only
            await postRunbookComment(
                payload.pull_request.number,
                runbook,
                prData.repoOwner,
                prData.repoName
            );

            console.log("📨 Runbook comment posted on PR");

        } catch (error) {
            console.error("Error processing GitHub webhook:", error);
        }
    });

    console.log("✓ GitHub Webhook Registered");

    if (useSocketMode) {
        // SocketModeReceiver only opens its WebSocket on start() — without
        // this, boot logs look fine but no Slack events ever arrive.
        await bolt.start();
        console.log("✓ Slack Socket Mode connected");
    }

    app.listen(PORT, () => {
        console.log(`✓ Server Listening on port ${PORT} → http://localhost:${PORT}`);
        console.log(`✓ Health check: http://localhost:${PORT}/healthz`);
    });

    const shutdown = (signal: string): void => {
        console.log(`Shutting down (${signal})`);
        outboxRelay.stop();
        process.exit(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
};

start().catch((error: unknown) => {
    // Without this, a failed startup becomes an unhandled promise rejection
    // (fatal on modern Node) with no diagnostic. Log and exit non-zero.
    console.error("Fatal startup error", error);
    process.exitCode = 1;
});
