/**
 * Item 4: REST Identity Headers Trusted Everywhere - Integration Tests
 *
 * These tests verify the identity middleware works correctly when applied
 * to the actual REST routes via Express.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { createIncidentsRouter } from "../api/routes/incidents.routes.js";
import { createTeamConfigRouter } from "../api/routes/teamConfig.routes.js";
import { identityMiddleware } from "../api/middleware/identity.middleware.js";
import type { IncidentCoordinator } from "../domains/incident/IncidentCoordinator.js";
import type { ChannelClientLike } from "../slack/SlackChannelManager.js";
import type { ProvisioningResult } from "../domains/incident/IncidentProvisioningWorkflow.js";
import { IncidentStatus } from "../domains/incident/IncidentStatus.js";
import { IncidentRole } from "../domains/incident/IncidentRoles.js";
import { Incident } from "../domains/incident/Incident.js";
import { IncidentSeverity } from "../domains/incident/IncidentSeverity.js";
import { IncidentAuthorizationError } from "../domains/incident/IncidentPermissions.js";
import { newCorrelationId } from "../observability/logger.js";
// InstallationModel is mocked via vi.mock
import type { IMembershipResolver } from "../domains/incident/IncidentRepository.js";
import { MembershipLevel, levelAtLeast } from "../domains/incident/IncidentRoles.js";

// Mock dependencies
vi.mock("../models/Installation.model.js", () => ({
  default: {
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
  },
}));
vi.mock("../observability/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  newCorrelationId: vi.fn(() => "test-correlation-id"),
}));

// Access mocked module in beforeEach
let mockInstallationModel: { findOne: ReturnType<typeof vi.fn>; findOneAndUpdate: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  vi.clearAllMocks();
  const mod = await import("../models/Installation.model.js");
  mockInstallationModel = mod.default as { findOne: ReturnType<typeof vi.fn>; findOneAndUpdate: ReturnType<typeof vi.fn> };
});

function createMockCoordinator(): IncidentCoordinator {
  const mockIncident = {
    id: "inc-123",
    teamId: "T123",
    title: "Test Incident",
    status: IncidentStatus.Investigating,
    severity: IncidentSeverity.Minor,
    timeline: [],
    activity: [],
    currentRoles: {},
    version: 1,
  } as unknown as Incident;

  return {
    declare: vi.fn().mockResolvedValue(mockIncident),
    get: vi.fn().mockResolvedValue(mockIncident),
    listOpen: vi.fn().mockResolvedValue([mockIncident]),
    rename: vi.fn().mockResolvedValue(mockIncident),
    changeStatus: vi.fn().mockResolvedValue(mockIncident),
    setSeverity: vi.fn().mockResolvedValue(mockIncident),
    assignRole: vi.fn().mockResolvedValue(mockIncident),
    unassignRole: vi.fn().mockResolvedValue(mockIncident),
    createAction: vi.fn().mockResolvedValue(mockIncident),
    updateAction: vi.fn().mockResolvedValue(mockIncident),
    createFollowUp: vi.fn().mockResolvedValue(mockIncident),
    updateFollowUp: vi.fn().mockResolvedValue(mockIncident),
    escalate: vi.fn().mockResolvedValue(mockIncident),
    handover: vi.fn().mockResolvedValue(mockIncident),
    addMessageRef: vi.fn().mockResolvedValue(mockIncident),
    linkChannel: vi.fn().mockResolvedValue(mockIncident),
    setInvestigationId: vi.fn().mockResolvedValue(mockIncident),
    setPrimaryInvestigationIdFromProvisioning: vi.fn().mockResolvedValue(mockIncident),
    linkExternalIdentity: vi.fn().mockResolvedValue(mockIncident),
    unlinkExternalIdentity: vi.fn().mockResolvedValue(mockIncident),
    syncExternalIdentities: vi.fn().mockResolvedValue(mockIncident),
    resolve: vi.fn().mockResolvedValue(mockIncident),
    cancel: vi.fn().mockResolvedValue(mockIncident),
    close: vi.fn().mockResolvedValue(mockIncident),
    acknowledgeRole: vi.fn().mockResolvedValue(mockIncident),
    findByChannel: vi.fn().mockResolvedValue(null),
    bus: { subscribe: vi.fn(), publish: vi.fn() },
  } as unknown as IncidentCoordinator;
}

function createMockProvisioningWorkflow(): {
  provision: ReturnType<typeof vi.fn>;
} {
  return {
    provision: vi.fn().mockResolvedValue({
      status: "COMPLETED",
      incidentId: "inc-123",
      channelId: "C123",
      investigationId: "inv-123",
    } as ProvisioningResult),
  };
}

function createMockMembership(): IMembershipResolver {
  return {
    resolveLevel: vi.fn().mockResolvedValue(MembershipLevel.Owner),
  };
}

function createApp() {
  const app = express();
  app.use(express.json());

  // Mock Slack client provider
  const getSlackClient = vi.fn().mockResolvedValue({
    conversations: { create: vi.fn().mockResolvedValue({ channel: { id: "C123" } }) },
    chat: { postMessage: vi.fn().mockResolvedValue({ ts: "1234567890.123456" }) },
  });

  const coordinator = createMockCoordinator();
  const provisioningWorkflow = createMockProvisioningWorkflow();
  const membership = createMockMembership();

  // Apply identity middleware to all /api routes
  const identity = identityMiddleware({ required: true });
  app.use("/api/incidents", identity, createIncidentsRouter({
    coordinator,
    provisioningWorkflow,
    getSlackClient,
  }));
  app.use("/api/team", identity, createTeamConfigRouter({ membership }));

  // Health check (no auth required)
  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  return { app, coordinator, provisioningWorkflow, membership, getSlackClient };
}

describe("REST Identity Integration (Item 4)", () => {
  let app: ReturnType<typeof createApp>["app"];
  let coordinator: ReturnType<typeof createMockCoordinator>;
  let provisioningWorkflow: ReturnType<typeof createMockProvisioningWorkflow>;
  let membership: ReturnType<typeof createMockMembership>;
  let getSlackClient: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const created = createApp();
    app = created.app;
    coordinator = created.coordinator;
    provisioningWorkflow = created.provisioningWorkflow;
    membership = created.membership;
    getSlackClient = created.getSlackClient;
  });

  describe("Health check endpoint", () => {
    it("is accessible without identity headers", async () => {
      const response = await request(app).get("/healthz");
      expect(response.status).toBe(200);
      expect(response.body.status).toBe("ok");
    });
  });

  describe("POST /api/incidents - create incident", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .send({ title: "Test Incident" });
      expect(response.status).toBe(401);
      expect(response.body.error).toBe("unauthorized");
    });

    it("returns 401 with missing x-team-id", async () => {
      const response = await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-user-id", "U456")
        .send({ title: "Test Incident" });
      expect(response.status).toBe(401);
      expect(response.body.error).toBe("unauthorized");
    });

    it("returns 401 with missing x-user-id", async () => {
      const response = await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .send({ title: "Test Incident" });
      expect(response.status).toBe(401);
      expect(response.body.error).toBe("unauthorized");
    });

    it("returns 401 with an oversized x-team-id (>200 chars) through the real app", async () => {
      // supertest cannot send control characters in headers (rejected by the
      // HTTP stack itself); the oversized case exercises the same
      // isValidIdentityValue validation through the actual wiring.
      const longTeamId = "T" + "x".repeat(200);
      const response = await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", longTeamId)
        .set("x-user-id", "U456")
        .send({ title: "Test Incident" });
      expect(response.status).toBe(401);
      expect(response.body.error).toBe("unauthorized");
    });

    it("succeeds with valid identity headers", async () => {
      const response = await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "test-key-123")
        .send({ title: "Test Incident", severity: "minor" });
      expect(response.status).toBe(201);
      expect(response.body.id).toBe("inc-123");
    });

    it("uses identity from headers in coordinator calls", async () => {
      await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "test-key-123")
        .send({ title: "Test Incident" });

      expect(provisioningWorkflow.provision).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "T123",
          reporterId: "U456",
          actor: "U456",
        })
      );
    });
  });

  describe("GET /api/incidents - list incidents", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app).get("/api/incidents");
      expect(response.status).toBe(401);
    });

    it("succeeds with valid identity headers", async () => {
      const response = await request(app)
        .get("/api/incidents")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456");
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body)).toBe(true);
    });

    it("passes teamId to coordinator", async () => {
      await request(app)
        .get("/api/incidents")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456");
      expect(coordinator.listOpen).toHaveBeenCalledWith("T123");
    });
  });

  describe("GET /api/incidents/:id - get incident", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app).get("/api/incidents/inc-123");
      expect(response.status).toBe(401);
    });

    it("succeeds with valid identity headers", async () => {
      const response = await request(app)
        .get("/api/incidents/inc-123")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456");
      expect(response.status).toBe(200);
    });

    it("passes teamId to coordinator", async () => {
      await request(app)
        .get("/api/incidents/inc-123")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456");
      expect(coordinator.get).toHaveBeenCalledWith("inc-123", "T123");
    });
  });

  describe("POST /api/incidents/:id/status - change status", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app)
        .post("/api/incidents/inc-123/status")
        .set("Content-Type", "application/json")
        .send({ status: "resolved" });
      expect(response.status).toBe(401);
    });

    it("passes actor from identity to coordinator", async () => {
      await request(app)
        .post("/api/incidents/inc-123/status")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .send({ status: "resolved" });
      expect(coordinator.changeStatus).toHaveBeenCalledWith(
        expect.objectContaining({ actor: "U456" }),
        "inc-123",
        "resolved"
      );
    });
  });

  describe("GET /api/team/config - get team config", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app).get("/api/team/config");
      expect(response.status).toBe(401);
    });

    it("succeeds with valid identity headers", async () => {
      const mockDoc = { teamId: "T123", defaultCommanderId: "U789" };
      mockInstallationModel.findOne.mockReturnValue({
        lean: () => Promise.resolve(mockDoc),
      } as any);

      const response = await request(app)
        .get("/api/team/config")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456");
      expect(response.status).toBe(200);
    });
  });

  describe("PUT /api/team/config/default-commander - update team config", () => {
    it("returns 401 without identity headers", async () => {
      const response = await request(app)
        .put("/api/team/config/default-commander")
        .set("Content-Type", "application/json")
        .send({ userId: "U789" });
      expect(response.status).toBe(401);
    });

    it("checks authorization via membership resolver", async () => {
      const mockDoc = { teamId: "T123", defaultCommanderId: "U789" };
      mockInstallationModel.findOneAndUpdate.mockResolvedValue(mockDoc as any);

      await request(app)
        .put("/api/team/config/default-commander")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .send({ userId: "U789" });

      expect(membership.resolveLevel).toHaveBeenCalledWith("T123", "U456");
    });
  });

  describe("Tenant isolation", () => {
    it("passes different teamIds to different requests", async () => {
      // Request 1
      await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T111")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "key-1")
        .send({ title: "Incident 1" });

      // Request 2
      await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T222")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "key-2")
        .send({ title: "Incident 2" });

      // Verify different teamIds were passed
      expect(provisioningWorkflow.provision).toHaveBeenNthCalledWith(1,
        expect.objectContaining({ teamId: "T111" })
      );
      expect(provisioningWorkflow.provision).toHaveBeenNthCalledWith(2,
        expect.objectContaining({ teamId: "T222" })
      );
    });

    it("does not leak identity between concurrent requests", async () => {
      // Simulate concurrent requests by making multiple rapid requests
      const promises = [
        request(app)
          .post("/api/incidents")
          .set("Content-Type", "application/json")
          .set("x-team-id", "T111")
          .set("x-user-id", "U111")
          .set("Idempotency-Key", "concurrent-1")
          .send({ title: "Incident 1" }),
        request(app)
          .post("/api/incidents")
          .set("Content-Type", "application/json")
          .set("x-team-id", "T222")
          .set("x-user-id", "U222")
          .set("Idempotency-Key", "concurrent-2")
          .send({ title: "Incident 2" }),
        request(app)
          .post("/api/incidents")
          .set("Content-Type", "application/json")
          .set("x-team-id", "T333")
          .set("x-user-id", "U333")
          .set("Idempotency-Key", "concurrent-3")
          .send({ title: "Incident 3" }),
      ];

      const responses = await Promise.all(promises);
      expect(responses.every(r => r.status === 201)).toBe(true);

      // Verify each request used its own identity
      const calls = vi.mocked(provisioningWorkflow.provision).mock.calls;
      expect(calls[0][0].teamId).toBe("T111");
      expect(calls[0][0].actor).toBe("U111");
      expect(calls[1][0].teamId).toBe("T222");
      expect(calls[1][0].actor).toBe("U222");
      expect(calls[2][0].teamId).toBe("T333");
      expect(calls[2][0].actor).toBe("U333");
    });
  });

  describe("Authorization still works", () => {
    it("rejects unauthorized operations via coordinator", async () => {
      const authError = new IncidentAuthorizationError("resolve", MembershipLevel.Viewer);
      coordinator.resolve = vi.fn().mockRejectedValue(authError);

      const response = await request(app)
        .post("/api/incidents/inc-123/resolve")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .send({ summary: "Resolved" });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe("forbidden");
    });
  });

  describe("Correlation ID handling", () => {
    it("uses provided correlation ID", async () => {
      await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "test-key")
        .set("x-correlation-id", "custom-correlation-123")
        .send({ title: "Test Incident" });

      expect(provisioningWorkflow.provision).toHaveBeenCalledWith(
        expect.objectContaining({ correlationId: "custom-correlation-123" })
      );
    });

    it("generates correlation ID when not provided", async () => {
      await request(app)
        .post("/api/incidents")
        .set("Content-Type", "application/json")
        .set("x-team-id", "T123")
        .set("x-user-id", "U456")
        .set("Idempotency-Key", "test-key")
        .send({ title: "Test Incident" });

      expect(provisioningWorkflow.provision).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: expect.any(String),
        })
      );
    });
  });
});