/**
 * Auth Routes Membership Resolution Tests
 *
 * Tests for POST /api/auth/resolve-workspaces and POST /api/auth/select-workspace
 * covering Slack OIDC and Email OTP paths with proper error handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

// Set required env vars BEFORE any imports that use them
process.env.SUPABASE_URL = "https://test.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
process.env.SLACK_SIGNING_SECRET = "test";
process.env.SLACK_CLIENT_ID = "test";
process.env.SLACK_CLIENT_SECRET = "test";
process.env.SLACK_REDIRECT_URI = "https://test.com";

// Hoisted mocks - these run before imports
const mockGetUser = vi.hoisted(() => vi.fn());
const mockLookupByEmail = vi.hoisted(() => vi.fn());
const mockUsersList = vi.hoisted(() => vi.fn());
const mockAuthTest = vi.hoisted(() => vi.fn());
const mockDecryptToken = vi.hoisted(() => vi.fn().mockReturnValue("xoxb-decrypted-token"));
const mockInstallationFindOne = vi.hoisted(() => vi.fn());
const mockInstallationFindOneAndUpdate = vi.hoisted(() => vi.fn());
const mockInstallationFind = vi.hoisted(() => vi.fn());
const mockMembershipFindOne = vi.hoisted(() => vi.fn());
const mockMembershipFindOneAndUpdate = vi.hoisted(() => vi.fn());
const mockMembershipUpdateOne = vi.hoisted(() => vi.fn());
const mockWorkspaceSlugAvailable = vi.hoisted(() => vi.fn());
const mockWorkspaceCreateWithOwner = vi.hoisted(() => vi.fn());
const mockWorkspaceModelFindOne = vi.hoisted(() => vi.fn());
const mockWorkspaceMembershipModelFindOne = vi.hoisted(() => vi.fn());
const mockWorkspaceMembershipModelFind = vi.hoisted(() => vi.fn());
const mockSlackWorkspaceMembershipFind = vi.hoisted(() => vi.fn());
const mockCreateSlackInstallLaunchUrl = vi.hoisted(() => vi.fn());
const mockInvitationCreate = vi.hoisted(() => vi.fn());
const mockInvitationList = vi.hoisted(() => vi.fn());
const mockInvitationRevoke = vi.hoisted(() => vi.fn());
const mockInvitationAccept = vi.hoisted(() => vi.fn());
const mockInvitationModelFindOne = vi.hoisted(() => vi.fn());

const MockWebClient = vi.hoisted(() => {
  return class MockWebClient {
    auth = {
      test: mockAuthTest,
    };
    users = {
      lookupByEmail: mockLookupByEmail,
      list: mockUsersList,
    };
    constructor() {}
  };
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    auth: {
      getUser: mockGetUser,
    },
  })),
}));

vi.mock("@slack/web-api", () => ({
  WebClient: MockWebClient,
}));

vi.mock("../slack/tokenCrypto.js", () => ({
  decryptToken: mockDecryptToken,
  encryptToken: vi.fn((t) => `enc:${t}`),
}));

vi.mock("../models/Installation.model.js", () => ({
  default: {
    findOne: mockInstallationFindOne,
    find: mockInstallationFind,
    findOneAndUpdate: mockInstallationFindOneAndUpdate,
  },
}));

vi.mock("../infrastructure/MongoWorkspaceRepository.js", () => ({
  MongoWorkspaceRepository: class {
    isSlugAvailable = mockWorkspaceSlugAvailable;
    createWithOwner = mockWorkspaceCreateWithOwner;
  },
}));

vi.mock("../models/Workspace.model.js", () => ({
  WorkspaceModel: {
    findOne: mockWorkspaceModelFindOne,
  },
}));

vi.mock("../models/WorkspaceMembership.model.js", () => ({
  WorkspaceMembershipModel: {
    findOne: mockWorkspaceMembershipModelFindOne,
    find: mockWorkspaceMembershipModelFind,
  },
}));

vi.mock("../models/WorkspaceInvitation.model.js", () => ({
  WorkspaceInvitationModel: {
    findOne: mockInvitationModelFindOne,
  },
}));

vi.mock("../infrastructure/MongoWorkspaceInvitationRepository.js", () => ({
  MongoWorkspaceInvitationRepository: class {
    createForMember = mockInvitationCreate;
    listForMember = mockInvitationList;
    revokeForMember = mockInvitationRevoke;
    accept = mockInvitationAccept;
  },
}));

vi.mock("../integrations/workspaceInvitationEmail.js", () => ({
  sendWorkspaceInvitationEmail: vi.fn().mockResolvedValue(false),
}));

vi.mock("../models/SlackUserWorkspaceMembership.model.js", () => ({
  default: {
    findOne: mockMembershipFindOne,
    find: mockSlackWorkspaceMembershipFind,
    findOneAndUpdate: mockMembershipFindOneAndUpdate,
    findOneAndDelete: vi.fn(),
    updateOne: mockMembershipUpdateOne,
    ensureIndexes: vi.fn().mockResolvedValue(undefined),
  },
}));

// Import AFTER mocks are set up
import createAuthRouter from "../api/routes/auth.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({
    createSlackInstallLaunchUrl: mockCreateSlackInstallLaunchUrl,
  }));
  return app;
}

function mockSupabaseUser(overrides = {}) {
  return {
    id: "supabase-user-123",
    email: "user@example.com",
    email_confirmed_at: "2024-01-01T00:00:00Z",
    identities: [
      {
        provider: "slack_oidc",
        provider_id: "U123",
        identity_data: {
          sub: "U123",
          "https://slack.com/team_id": "T123",
          "https://slack.com/team_name": "Test Workspace",
        },
      },
    ],
    ...overrides,
  };
}

function mockInstallation(overrides = {}) {
  return {
    teamId: "T123",
    teamName: "Test Workspace",
    botToken: "enc:xoxb-test-token",
    botUserId: "B123",
    ...overrides,
  };
}

function createLeanMock(result: any) {
  const query: any = {};
  query.select = vi.fn(() => query);
  query.lean = vi.fn(() => query);
  query.sort = vi.fn(() => query);
  query.exec = vi.fn().mockResolvedValue(result);
  query.then = (resolve: (value: any) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return query;
}

describe("Auth Routes - Membership Resolution", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Setup default Supabase and Slack API mocks
    mockGetUser.mockResolvedValue({ data: { user: mockSupabaseUser() }, error: null });
    mockAuthTest.mockResolvedValue({ ok: true, team_id: "T123" });
    mockUsersList.mockResolvedValue({
      ok: true,
      members: [
        { id: "U123", name: "current-user", profile: { email: "user@example.com", real_name: "Current User" } },
        { id: "UPENDING", name: "pending-user", profile: { email: "new.pending@example.com", real_name: "New Pending User" } },
        { id: "UJOINED", name: "joined-user", profile: { email: "new.joined@example.com", real_name: "New Joined User" } },
        { id: "UNEW", name: "new-member", profile: { email: "new.member@example.com", real_name: "New Member", image_48: "https://cdn.example.com/new-member.png" } },
        { id: "UBOT", name: "new-bot", is_bot: true, profile: { email: "new.bot@example.com", real_name: "New Bot" } },
        { id: "UDELETED", name: "new-deleted", deleted: true, profile: { email: "new.deleted@example.com", real_name: "New Deleted" } },
      ],
      response_metadata: { next_cursor: "" },
    });

    // Setup default InstallationModel mocks - need to return object with .lean()
    mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
    mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));
    mockInstallationFindOneAndUpdate.mockReturnValue(
      createLeanMock(mockInstallation({ workspaceId: "workspace-123" })),
    );

    // Setup default MembershipModel mocks
    mockMembershipFindOne.mockReturnValue(createLeanMock(null));
    mockMembershipFindOneAndUpdate.mockResolvedValue({});
    mockMembershipUpdateOne.mockResolvedValue({});
    mockWorkspaceSlugAvailable.mockResolvedValue(true);
    mockWorkspaceModelFindOne.mockReturnValue(createLeanMock({
      _id: "workspace-123",
      name: "Acme Engineering",
      status: "active",
    }));
    mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock({
      workspaceId: "workspace-123",
      userId: "supabase-user-123",
      role: "owner",
      status: "active",
    }));
    mockWorkspaceMembershipModelFind.mockReturnValue(createLeanMock([
      { userId: "workspace-member-456" },
    ]));
    mockSlackWorkspaceMembershipFind.mockReturnValue(createLeanMock([
      { slackUserId: "UJOINED" },
    ]));
    mockCreateSlackInstallLaunchUrl.mockResolvedValue("https://backend.example/slack/install/workspace/one-time-token");
    const invitationDate = new Date("2026-12-20T00:00:00.000Z");
    mockInvitationCreate.mockImplementation(async (params: any) => ({
      id: "invitation-123",
      workspaceId: params.workspaceId,
      email: params.email,
      role: params.role,
      invitedByUserId: params.actorUserId,
      status: "pending",
      expiresAt: params.expiresAt,
      createdAt: invitationDate,
      updatedAt: invitationDate,
    }));
    mockInvitationList.mockResolvedValue([{
      id: "invitation-123",
      workspaceId: "workspace-123",
      email: "member@example.com",
      role: "member",
      invitedByUserId: "supabase-user-123",
      status: "pending",
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      createdAt: invitationDate,
      updatedAt: invitationDate,
    }]);
    mockInvitationRevoke.mockResolvedValue({
      id: "invitation-123",
      workspaceId: "workspace-123",
      email: "member@example.com",
      role: "member",
      invitedByUserId: "supabase-user-123",
      status: "revoked",
      expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      createdAt: invitationDate,
      updatedAt: invitationDate,
    });
    mockInvitationAccept.mockResolvedValue({
      workspaceId: "workspace-123",
      workspaceName: "Acme Engineering",
      role: "member",
    });
    mockInvitationModelFindOne.mockReturnValue(createLeanMock(null));
    mockInvitationModelFindOne.mockReturnValue(createLeanMock(null));
    mockWorkspaceCreateWithOwner.mockResolvedValue({
      id: "workspace-123",
      name: "Acme Engineering",
      slug: "acme-engineering",
      organizationDetails: { industry: "Software" },
      createdByUserId: "supabase-user-123",
      status: "active",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    app = createApp();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("POST /api/auth/create-workspace", () => {
    it("requires a verified Supabase session", async () => {
      mockGetUser.mockResolvedValue({ data: { user: null }, error: new Error("invalid token") });

      const response = await request(app).post("/api/auth/create-workspace").send({
        name: "Acme Engineering",
        slug: "acme-engineering",
      });

      expect(response.status).toBe(401);
      expect(mockWorkspaceCreateWithOwner).not.toHaveBeenCalled();
    });

    it("creates the workspace and assigns ownership to the verified user, not the request body", async () => {
      const response = await request(app)
        .post("/api/auth/create-workspace")
        .set("Authorization", "Bearer valid-token")
        .send({
          name: "  Acme Engineering  ",
          slug: "Acme-Engineering",
          createdByUserId: "attacker-controlled-user-id",
          organizationDetails: {
            website: "https://acme.example",
            industry: "  Software  ",
            companySize: "51-200 employees",
          },
        });

      expect(response.status).toBe(201);
      expect(response.body.workspace.id).toBe("workspace-123");
      expect(mockWorkspaceSlugAvailable).toHaveBeenCalledWith("acme-engineering");
      expect(mockWorkspaceCreateWithOwner).toHaveBeenCalledWith({
        name: "Acme Engineering",
        slug: "acme-engineering",
        organizationDetails: {
          website: "https://acme.example",
          industry: "Software",
          companySize: "51-200 employees",
        },
        createdByUserId: "supabase-user-123",
      });
    });

    it("returns 409 when the requested workspace URL is already taken", async () => {
      mockWorkspaceSlugAvailable.mockResolvedValue(false);

      const response = await request(app)
        .post("/api/auth/create-workspace")
        .set("Authorization", "Bearer valid-token")
        .send({
          name: "Acme Engineering",
          slug: "acme-engineering",
        });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("WORKSPACE_SLUG_CONFLICT");
      expect(mockWorkspaceCreateWithOwner).not.toHaveBeenCalled();
    });

    it("rejects malformed organization details without touching persistence", async () => {
      const response = await request(app)
        .post("/api/auth/create-workspace")
        .set("Authorization", "Bearer valid-token")
        .send({
          name: "Acme Engineering",
          slug: "acme-engineering",
          organizationDetails: { industry: ["Software"] },
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("bad_request");
      expect(mockWorkspaceCreateWithOwner).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/auth/resolve-workspaces", () => {
    describe("Slack OIDC path (slackTeamId + slackUserId present)", () => {
      it("returns connected workspace when installation exists", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(1);
        expect(response.body.workspaces[0]).toEqual({
          teamId: "T123",
          teamName: "Test Workspace",
          connected: true,
        });
        expect(response.body.redirectTo).toBe("/app");
      });

      it("returns empty workspaces when installation not found", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(null));

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(0);
        expect(response.body.redirectTo).toBe("/workspace-selector");
      });

      it("upserts membership record for Slack OIDC path", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));

        await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(mockMembershipFindOneAndUpdate).toHaveBeenCalledWith(
          { supabaseUserId: "supabase-user-123", teamId: "T123" },
          expect.objectContaining({
            $set: expect.objectContaining({
              supabaseUserId: "supabase-user-123",
              slackUserId: "U123",
              teamId: "T123",
              teamName: "Test Workspace",
              slackUserActive: true,
            }),
          }),
          { upsert: true, new: true }
        );
      });
    });

    describe("Email OTP path (no Slack identity, email present)", () => {
      beforeEach(() => {
        mockGetUser.mockResolvedValue({
          data: {
            user: mockSupabaseUser({
              identities: [], // No Slack identity
            }),
          },
          error: null,
        });
      });

      it("returns 403 when email is not verified", async () => {
        mockGetUser.mockResolvedValue({
          data: {
            user: mockSupabaseUser({
              identities: [],
              email_confirmed_at: null,
            }),
          },
          error: null,
        });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(403);
        expect(response.body.error).toBe("email_unverified");
      });

      it("looks up user by email across all installations", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([
          mockInstallation({ teamId: "T123", teamName: "Workspace 1" }),
          mockInstallation({ teamId: "T456", teamName: "Workspace 2" }),
        ]));

        // First workspace: user found
        mockLookupByEmail
          .mockResolvedValueOnce({
            ok: true,
            user: { id: "U123", team_id: "T123", deleted: false },
          })
          // Second workspace: user not found
          .mockResolvedValueOnce({
            ok: true,
            user: null,
          });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(1);
        expect(response.body.workspaces[0].teamId).toBe("T123");
        expect(mockLookupByEmail).toHaveBeenCalledTimes(2);
      });

      it("handles users_not_found gracefully (continues to next workspace)", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([
          mockInstallation({ teamId: "T123" }),
          mockInstallation({ teamId: "T456" }),
        ]));

        mockLookupByEmail
          .mockResolvedValueOnce({ ok: true, user: null }) // T123: not found
          .mockResolvedValueOnce({
            ok: true,
            user: { id: "U456", team_id: "T456", deleted: false },
          }); // T456: found

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(1);
        expect(response.body.workspaces[0].teamId).toBe("T456");
      });

      it("returns 503 when Slack API is rate limited", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));

        const rateLimitError = new Error("rate_limited");
        (rateLimitError as any).data = { error: "rate_limited", retry_after: 30 };
        (rateLimitError as any).status = 429;
        mockLookupByEmail.mockRejectedValue(rateLimitError);

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(503);
        expect(response.body.error).toBe("temporary_unavailable");
      });

      it("returns 500 when bot token is missing required scopes", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));

        const scopeError = new Error("missing_scope");
        (scopeError as any).data = { error: "missing_scope" };
        mockLookupByEmail.mockRejectedValue(scopeError);

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(500);
        expect(response.body.error).toBe("configuration_error");
      });

      it("returns 500 when bot token is revoked", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));

        const revokedError = new Error("token_revoked");
        (revokedError as any).data = { error: "invalid_auth" };
        mockLookupByEmail.mockRejectedValue(revokedError);

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(500);
        expect(response.body.error).toBe("configuration_error");
      });

      it("returns 503 when Slack API is unavailable", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));

        const outageError = new Error("service_unavailable");
        (outageError as any).data = { error: "service_unavailable" };
        (outageError as any).status = 503;
        mockLookupByEmail.mockRejectedValue(outageError);

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(503);
        expect(response.body.error).toBe("temporary_unavailable");
      });

      it("skips deactivated users", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation()]));

        mockLookupByEmail.mockResolvedValue({
          ok: true,
          user: { id: "U123", team_id: "T123", deleted: true }, // deactivated
        });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(0);
      });

      it("verifies user belongs to expected team", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([mockInstallation({ teamId: "T123" })]));

        // User found but belongs to different team
        mockLookupByEmail.mockResolvedValue({
          ok: true,
          user: { id: "U123", team_id: "T999", deleted: false },
        });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(0);
      });

      it("includes partial errors in response when some workspaces fail", async () => {
        mockInstallationFind.mockReturnValue(createLeanMock([
          mockInstallation({ teamId: "T123" }),
          mockInstallation({ teamId: "T456" }),
        ]));

        // T123: rate limited (retryable)
        const rateLimitError = new Error("rate_limited");
        (rateLimitError as any).data = { error: "rate_limited" };
        // T456: user found
        mockLookupByEmail
          .mockRejectedValueOnce(rateLimitError)
          .mockResolvedValueOnce({
            ok: true,
            user: { id: "U456", team_id: "T456", deleted: false },
          });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer valid-token");

        expect(response.status).toBe(200);
        expect(response.body.workspaces).toHaveLength(1);
        expect(response.body.partialErrors).toBeDefined();
        expect(response.body.partialErrors.length).toBe(1);
        expect(response.body.partialErrors[0].teamId).toBe("T123");
        expect(response.body.partialErrors[0].retryable).toBe(true);
      });
    });

    describe("Authentication errors", () => {
      it("returns 401 without token", async () => {
        const response = await request(app)
          .post("/api/auth/resolve-workspaces");

        expect(response.status).toBe(401);
        expect(response.body.error).toBe("unauthorized");
      });

      it("returns 401 with invalid token", async () => {
        mockGetUser.mockResolvedValue({ data: { user: null }, error: { message: "invalid token" } });

        const response = await request(app)
          .post("/api/auth/resolve-workspaces")
          .set("Authorization", "Bearer invalid-token");

        expect(response.status).toBe(401);
        expect(response.body.error).toBe("unauthorized");
      });
    });
  });

  describe("POST /api/auth/select-workspace", () => {
    beforeEach(() => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
    });

    describe("Slack OIDC path", () => {
      it("allows selection when teamId matches Slack identity", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(200);
        expect(response.body.redirectTo).toBe("/app");
        expect(response.body.teamId).toBe("T123");
      });

      it("rejects selection when teamId does not match Slack identity", async () => {
        // User has Slack identity for T123, but tries to select T456
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation({ teamId: "T456" })));

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T456" });

        expect(response.status).toBe(403);
        expect(response.body.error).toBe("forbidden");
      });

      it("updates revalidation timestamp on successful selection", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock({
          _id: "membership-123",
          slackUserActive: true,
          lastRevalidatedAt: new Date(),
        }));

        await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(mockMembershipUpdateOne).toHaveBeenCalledWith(
          { _id: "membership-123" },
          { $set: { lastRevalidatedAt: expect.any(Date) } }
        );
      });
    });

    describe("Email OTP path", () => {
      beforeEach(() => {
        mockGetUser.mockResolvedValue({
          data: {
            user: mockSupabaseUser({
              identities: [], // No Slack identity
            }),
          },
          error: null,
        });
      });

      it("allows selection with fresh cached membership (< 24h)", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock({
          _id: "membership-123",
          slackUserActive: true,
          lastRevalidatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000), // 2 hours ago
        }));

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(200);
        expect(response.body.redirectTo).toBe("/app");
      });

      it("triggers revalidation when cached membership is stale (> 24h)", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock({
          _id: "membership-123",
          slackUserActive: true,
          lastRevalidatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000), // 48 hours ago
        }));

        mockLookupByEmail.mockResolvedValue({
          ok: true,
          user: { id: "U123", team_id: "T123", deleted: false },
        });

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(200);
        expect(mockLookupByEmail).toHaveBeenCalled();
      });

      it("rejects when cached membership shows inactive user", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock({
          _id: "membership-123",
          slackUserActive: false, // inactive
          lastRevalidatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        }));
        // Simulate Slack API returning user_not_found (user was deactivated)
        const notFoundError = new Error("users_not_found");
        (notFoundError as any).data = { error: "users_not_found" };
        mockLookupByEmail.mockRejectedValue(notFoundError);

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(403);
        expect(response.body.error).toBe("forbidden");
      });

      it("revalidates against Slack when no cached membership exists", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock(null));

        mockLookupByEmail.mockResolvedValue({
          ok: true,
          user: { id: "U123", team_id: "T123", deleted: false },
        });

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(200);
        expect(mockLookupByEmail).toHaveBeenCalled();
      });

      it("returns 404 when workspace not connected", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(null));

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T999" });

        expect(response.status).toBe(404);
        expect(response.body.error).toBe("workspace_not_connected");
      });

      it("returns 400 when teamId missing", async () => {
        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({});

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("bad_request");
      });

      it("returns 503 when revalidation hits rate limit", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock(null));

        const rateLimitError = new Error("rate_limited");
        (rateLimitError as any).data = { error: "rate_limited" };
        mockLookupByEmail.mockRejectedValue(rateLimitError);

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(503);
        expect(response.body.error).toBe("temporary_unavailable");
      });

      it("returns 500 when revalidation finds missing scopes", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock(null));

        const scopeError = new Error("missing_scope");
        (scopeError as any).data = { error: "missing_scope" };
        mockLookupByEmail.mockRejectedValue(scopeError);

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(500);
        expect(response.body.error).toBe("configuration_error");
      });

      it("returns 403 when revalidation returns users_not_found", async () => {
        mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));
        mockMembershipFindOne.mockReturnValue(createLeanMock(null));

        const notFoundError = new Error("users_not_found");
        (notFoundError as any).data = { error: "users_not_found" };
        mockLookupByEmail.mockRejectedValue(notFoundError);

        const response = await request(app)
          .post("/api/auth/select-workspace")
          .set("Authorization", "Bearer valid-token")
          .send({ teamId: "T123" });

        expect(response.status).toBe(403);
        expect(response.body.error).toBe("forbidden");
      });
    });
  });

  describe("POST /api/auth/workspace-status", () => {
    it("returns connected status when the Slack installation is linked to a RunbookAI workspace", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation({
        workspaceId: "workspace-123",
      })));

      const response = await request(app)
        .post("/api/auth/workspace-status")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        connected: true,
        appInstalled: true,
        linkedWorkspaceId: "workspace-123",
        teamId: "T123",
        redirectTo: "/workspace-selector",
      });
    });

    it("routes a manually installed but unlinked Slack app to workspace creation", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));

      const response = await request(app)
        .post("/api/auth/workspace-status")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        connected: false,
        appInstalled: true,
        linkedWorkspaceId: null,
        teamId: "T123",
        redirectTo: "/organization-details",
      });
    });

    it("returns not installed when no Slack installation exists", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/workspace-status")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        connected: false,
        appInstalled: false,
        linkedWorkspaceId: null,
        redirectTo: "/organization-details",
      });
    });

    it("returns 400 when Slack identity missing from session", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser({ identities: [] }) },
        error: null,
      });

      const response = await request(app)
        .post("/api/auth/workspace-status")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("slack_identity_missing");
    });
  });

  describe("POST /api/auth/workspace-integration-status", () => {
    it("returns the workspace-linked Slack installation for an email-authenticated member", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser({ identities: [] }) },
        error: null,
      });
      mockWorkspaceModelFindOne.mockReturnValue(createLeanMock({
        _id: "workspace-123",
        name: "Acme Engineering",
        status: "active",
      }));
      mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock({
        role: "owner",
        status: "active",
      }));
      mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation({
        workspaceId: "workspace-123",
        teamName: "Acme Slack",
      })));

      const response = await request(app)
        .post("/api/auth/workspace-integration-status")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        workspaceId: "workspace-123",
        workspaceName: "Acme Engineering",
        slackConnected: true,
        slackTeamId: "T123",
        slackTeamName: "Acme Slack",
        slackAppInstalled: true,
        slackInstallationConflict: false,
        workspaceRole: "owner",
      });
      expect(mockWorkspaceMembershipModelFindOne).toHaveBeenCalledWith({
        workspaceId: "workspace-123",
        userId: "supabase-user-123",
        status: "active",
      });
    });

    it("detects when the signed-in Slack team is already linked to a different RunbookAI workspace", async () => {
      mockWorkspaceModelFindOne.mockReturnValue(createLeanMock({
        _id: "workspace-123",
        name: "Acme Engineering",
        status: "active",
      }));
      mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock({
        role: "owner",
        status: "active",
      }));
      mockInstallationFindOne
        .mockReturnValueOnce(createLeanMock(null))
        .mockReturnValueOnce(createLeanMock(mockInstallation({
          workspaceId: "another-runbookai-workspace",
        })));

      const response = await request(app)
        .post("/api/auth/workspace-integration-status")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        slackConnected: false,
        slackTeamId: "T123",
        slackAppInstalled: true,
        slackInstallationConflict: true,
      });
    });

    it("rejects users who are not members of the requested workspace", async () => {
      mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/workspace-integration-status")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(403);
    });
  });

  describe("POST /api/auth/slack/link-existing-installation", () => {
    it("links an already-installed Slack app to the authenticated Owner workspace", async () => {
      mockInstallationFindOne
        .mockReturnValueOnce(createLeanMock(mockInstallation()))
        .mockReturnValueOnce(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/slack/link-existing-installation")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        connected: true,
        workspaceId: "workspace-123",
        teamId: "T123",
        teamName: "Test Workspace",
      });
      expect(mockInstallationFindOneAndUpdate).toHaveBeenCalledWith(
        {
          teamId: "T123",
          botToken: { $exists: true, $ne: null },
          $or: [
            { workspaceId: { $exists: false } },
            { workspaceId: null },
            { workspaceId: "workspace-123" },
          ],
        },
        { $set: { workspaceId: "workspace-123" } },
        { new: true, runValidators: true },
      );
    });

    it("requires a verified Slack OIDC identity", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser({ identities: [] }) },
        error: null,
      });

      const response = await request(app)
        .post("/api/auth/slack/link-existing-installation")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("slack_identity_missing");
      expect(mockInstallationFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("does not link an installation that belongs to another RunbookAI workspace", async () => {
      mockInstallationFindOne.mockReturnValueOnce(createLeanMock(
        mockInstallation({ workspaceId: "another-workspace" }),
      ));

      const response = await request(app)
        .post("/api/auth/slack/link-existing-installation")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("slack_team_already_linked");
      expect(mockInstallationFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("does not link a Slack workspace when the RunbookAI workspace has another installation", async () => {
      mockInstallationFindOne
        .mockReturnValueOnce(createLeanMock(mockInstallation()))
        .mockReturnValueOnce(createLeanMock(mockInstallation({ teamId: "T999" })));

      const response = await request(app)
        .post("/api/auth/slack/link-existing-installation")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("workspace_slack_already_linked");
      expect(mockInstallationFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("rejects a workspace Member", async () => {
      mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/slack/link-existing-installation")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(403);
      expect(mockInstallationFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/auth/slack/install-launch", () => {
    it("issues a one-time install URL to an email-authenticated active Owner or Admin", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser({ identities: [] }) },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/slack/install-launch")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(200);
      expect(response.body.installUrl).toBe("https://backend.example/slack/install/workspace/one-time-token");
      expect(mockWorkspaceMembershipModelFindOne).toHaveBeenCalledWith({
        workspaceId: "workspace-123",
        userId: "supabase-user-123",
        status: "active",
        role: { $in: ["owner", "admin"] },
      });
      expect(mockCreateSlackInstallLaunchUrl).toHaveBeenCalledWith({
        workspaceId: "workspace-123",
        initiatedByUserId: "supabase-user-123",
      });
    });

    it("rejects a Member and does not create an install URL", async () => {
      mockWorkspaceMembershipModelFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/slack/install-launch")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(403);
      expect(mockCreateSlackInstallLaunchUrl).not.toHaveBeenCalled();
    });

    it("binds the phase-three install to the verified Slack OIDC team", async () => {
      mockInstallationFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/slack/install-launch")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(200);
      expect(mockCreateSlackInstallLaunchUrl).toHaveBeenCalledWith({
        workspaceId: "workspace-123",
        initiatedByUserId: "supabase-user-123",
        expectedSlackTeamId: "T123",
      });
    });

    it("rejects a Slack OIDC team already linked to another RunbookAI workspace", async () => {
      mockInstallationFindOne.mockImplementation((query: any) =>
        createLeanMock(
          query.teamId === "T123"
            ? mockInstallation({ workspaceId: "another-workspace" })
            : null,
        ),
      );

      const response = await request(app)
        .post("/api/auth/slack/install-launch")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("slack_team_already_linked");
      expect(mockCreateSlackInstallLaunchUrl).not.toHaveBeenCalled();
    });

    it("rejects a workspace that is already linked to Slack", async () => {
      mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation({
        workspaceId: "workspace-123",
      })));

      const response = await request(app)
        .post("/api/auth/slack/install-launch")
        .set("Authorization", "Bearer valid-token")
        .send({ workspaceId: "workspace-123" });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("slack_already_linked");
      expect(mockCreateSlackInstallLaunchUrl).not.toHaveBeenCalled();
    });
  });

  describe("Workspace invitation endpoints", () => {
    it("returns matching Slack members and excludes the inviter, existing members, pending invitees, bots, and deleted users", async () => {
      mockInvitationList.mockResolvedValueOnce([{
        id: "pending-new-member",
        workspaceId: "workspace-123",
        email: "new.pending@example.com",
        role: "member",
        invitedByUserId: "supabase-user-123",
        status: "pending",
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
        createdAt: new Date("2026-12-20T00:00:00.000Z"),
        updatedAt: new Date("2026-12-20T00:00:00.000Z"),
      }]);

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "new" })
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body.members).toEqual([{
        id: "UNEW",
        name: "New Member",
        email: "new.member@example.com",
        avatarUrl: "https://cdn.example.com/new-member.png",
      }]);
      expect(mockDecryptToken).toHaveBeenCalledWith("enc:xoxb-test-token");
      expect(mockAuthTest).toHaveBeenCalledOnce();
      expect(mockUsersList).toHaveBeenCalledWith({ limit: 200 });
      expect(mockSlackWorkspaceMembershipFind).toHaveBeenCalledWith(expect.objectContaining({
        teamId: "T123",
        supabaseUserId: { $in: ["workspace-member-456"] },
        slackUserActive: true,
      }));
    });

    it("follows Slack users.list cursor pagination", async () => {
      mockUsersList
        .mockResolvedValueOnce({
          ok: true,
          members: [],
          response_metadata: { next_cursor: "cursor-page-2" },
        })
        .mockResolvedValueOnce({
          ok: true,
          members: [{
            id: "UCURSOR",
            name: "cursor-person",
            profile: { email: "cursor@example.com", real_name: "Cursor Person" },
          }],
          response_metadata: { next_cursor: "" },
        });

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "cursor" })
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body.members).toEqual([{
        id: "UCURSOR",
        name: "Cursor Person",
        email: "cursor@example.com",
      }]);
      expect(mockUsersList).toHaveBeenNthCalledWith(1, { limit: 200 });
      expect(mockUsersList).toHaveBeenNthCalledWith(2, { limit: 200, cursor: "cursor-page-2" });
    });

    it("explains when Slack member email addresses are not visible to the installation", async () => {
      mockUsersList.mockResolvedValueOnce({
        ok: true,
        members: [{ id: "UWITHOUTEMAIL", name: "teammate", profile: { real_name: "Teammate" } }],
        response_metadata: { next_cursor: "" },
      });

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "team" })
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("slack_directory_scope_missing");
    });

    it("requires a verified Supabase session before searching the Slack directory", async () => {
      mockGetUser.mockResolvedValue({ data: { user: null }, error: new Error("bad token") });

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "alex" });

      expect(response.status).toBe(401);
      expect(mockAuthTest).not.toHaveBeenCalled();
      expect(mockUsersList).not.toHaveBeenCalled();
    });

    it("does not expose Slack directory results to a non-manager", async () => {
      const { WorkspaceAccessDeniedError } = await import("../domains/workspace/WorkspaceErrors.js");
      mockInvitationList.mockRejectedValueOnce(
        new WorkspaceAccessDeniedError("Only workspace Owners and Admins can manage invitations"),
      );

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "alex" })
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(403);
      expect(mockUsersList).not.toHaveBeenCalled();
    });

    it("reports missing Slack directory scopes without breaking manual email invitations", async () => {
      mockUsersList.mockRejectedValueOnce({
        data: { error: "missing_scope" },
        message: "missing_scope",
      });

      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/slack-members")
        .query({ q: "alex" })
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("slack_directory_scope_missing");
    });

    it("creates an Admin or Member invitation for the verified Owner and returns a copyable URL", async () => {
      const response = await request(app)
        .post("/api/auth/workspaces/workspace-123/invitations")
        .set("Authorization", "Bearer valid-token")
        .send({ email: " New.Member@Example.com ", role: "admin" });

      expect(response.status).toBe(201);
      expect(response.body.invitation.email).toBe("new.member@example.com");
      expect(response.body.invitation.role).toBe("admin");
      expect(response.body.invitationUrl).toContain("/accept-invitation?token=");
      expect(response.body.emailSent).toBe(false);
      expect(mockInvitationCreate).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: "workspace-123",
        actorUserId: "supabase-user-123",
        email: "new.member@example.com",
        normalizedEmail: "new.member@example.com",
        role: "admin",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }));
    });

    it("does not allow a workspace creator to invite their own email", async () => {
      const response = await request(app)
        .post("/api/auth/workspaces/workspace-123/invitations")
        .set("Authorization", "Bearer valid-token")
        .send({ email: " USER@example.com ", role: "member" });

      expect(response.status).toBe(409);
      expect(response.body.error).toBe("cannot_invite_self");
      expect(mockInvitationCreate).not.toHaveBeenCalled();
    });

    it("rejects Owner as an invitational role", async () => {
      const response = await request(app)
        .post("/api/auth/workspaces/workspace-123/invitations")
        .set("Authorization", "Bearer valid-token")
        .send({ email: "member@example.com", role: "owner" });

      expect(response.status).toBe(400);
      expect(mockInvitationCreate).not.toHaveBeenCalled();
    });

    it("returns 401 when the inviter has no verified Supabase session", async () => {
      mockGetUser.mockResolvedValue({ data: { user: null }, error: new Error("bad token") });
      const response = await request(app)
        .post("/api/auth/workspaces/workspace-123/invitations")
        .send({ email: "member@example.com", role: "member" });

      expect(response.status).toBe(401);
      expect(mockInvitationCreate).not.toHaveBeenCalled();
    });

    it("returns 403 when repository authorization rejects a non-Owner/Admin", async () => {
      const { WorkspaceAccessDeniedError } = await import("../domains/workspace/WorkspaceErrors.js");
      mockInvitationCreate.mockRejectedValueOnce(new WorkspaceAccessDeniedError("Only workspace Owners and Admins can manage invitations"));

      const response = await request(app)
        .post("/api/auth/workspaces/workspace-123/invitations")
        .set("Authorization", "Bearer valid-token")
        .send({ email: "member@example.com", role: "member" });

      expect(response.status).toBe(403);
    });

    it("lists invitations for the active workspace manager", async () => {
      const response = await request(app)
        .get("/api/auth/workspaces/workspace-123/invitations")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body.workspace.name).toBe("Acme Engineering");
      expect(response.body.invitations).toHaveLength(1);
      expect(mockInvitationList).toHaveBeenCalledWith("workspace-123", "supabase-user-123");
    });

    it("revokes a pending invitation for the verified workspace manager", async () => {
      const response = await request(app)
        .delete("/api/auth/workspaces/workspace-123/invitations/invitation-123")
        .set("Authorization", "Bearer valid-token");

      expect(response.status).toBe(200);
      expect(response.body.invitation.status).toBe("revoked");
      expect(mockInvitationRevoke).toHaveBeenCalledWith(
        "workspace-123",
        "invitation-123",
        "supabase-user-123",
      );
    });

    it("rejects invitation acceptance when the account email is not verified", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser({ email_confirmed_at: null }) },
        error: null,
      });

      const response = await request(app)
        .post("/api/auth/invitations/accept")
        .set("Authorization", "Bearer valid-token")
        .send({ token: "x".repeat(48) });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe("email_unverified");
      expect(mockInvitationAccept).not.toHaveBeenCalled();
    });

    it("accepts an invitation using the verified user's email and identity", async () => {
      const response = await request(app)
        .post("/api/auth/invitations/accept")
        .set("Authorization", "Bearer valid-token")
        .send({ token: "x".repeat(48) });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        accepted: true,
        workspaceId: "workspace-123",
        role: "member",
      });
      expect(mockInvitationAccept).toHaveBeenCalledWith(expect.objectContaining({
        acceptedByUserId: "supabase-user-123",
        normalizedEmail: "user@example.com",
        tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }));
    });

    it("previews a valid invitation without requiring an authenticated session", async () => {
      mockInvitationModelFindOne.mockReturnValue(createLeanMock({
        workspaceId: "workspace-123",
        email: "member@example.com",
        role: "member",
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      }));

      const response = await request(app)
        .post("/api/auth/invitations/preview")
        .send({ token: "x".repeat(48) });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        email: "member@example.com",
        role: "member",
        workspaceName: "Acme Engineering",
      });
    });
  });

  describe("POST /api/auth/request-access", () => {
    it("accepts access request for known workspace", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(mockInstallation()));

      const response = await request(app)
        .post("/api/auth/request-access")
        .set("Authorization", "Bearer valid-token")
        .send({ slackTeamId: "T123" });

      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
    });

    it("returns 404 for unknown workspace", async () => {
      mockGetUser.mockResolvedValue({
        data: { user: mockSupabaseUser() },
        error: null,
      });
      mockInstallationFindOne.mockReturnValue(createLeanMock(null));

      const response = await request(app)
        .post("/api/auth/request-access")
        .set("Authorization", "Bearer valid-token")
        .send({ slackTeamId: "T999" });

      expect(response.status).toBe(404);
      expect(response.body.error).toBe("workspace_not_found");
    });
  });
});