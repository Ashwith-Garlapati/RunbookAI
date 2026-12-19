/**
 * REST API - incident coordination endpoints.
 *
 * Conventions: JSON in/out, team scoping on every route, server-side auth via
 * IncidentCoordinator (never direct DB). Identity is resolved by the
 * centralized identity middleware (see api/identity.middleware.ts).
 * The middleware enforces the trust boundary: headers are only trusted when
 * the request comes through a verified gateway/proxy.
 */

import { Router, type Request, type Response } from "express";

import type { IncidentCoordinator } from "../../domains/incident/IncidentCoordinator.js";
import type { Incident } from "../../domains/incident/Incident.js";
import { IncidentStatus } from "../../domains/incident/IncidentStatus.js";
import { parseSeverity } from "../../domains/incident/IncidentSeverity.js";
import { parseRole, IncidentRole } from "../../domains/incident/IncidentRoles.js";
import { IncidentAuthorizationError } from "../../domains/incident/IncidentPermissions.js";
import { IncidentVersionConflictError } from "../../domains/incident/IncidentRepository.js";
import type { ProvisioningResult } from "../../domains/incident/IncidentProvisioningWorkflow.js";
import type { ChannelClientLike } from "../../slack/SlackChannelManager.js";
import { logger } from "../../observability/logger.js";
import { getRequestIdentity } from "../middleware/identity.middleware.js";

export interface IncidentsApiDeps {
  coordinator: IncidentCoordinator;
  /** Resolve the bot-authorized Slack client for the authenticated workspace. */
  getSlackClient(teamId: string): Promise<ChannelClientLike>;
  provisioningWorkflow: {
    provision(params: {
      teamId: string;
      organizationId?: string;
      title: string;
      description?: string;
      incidentType?: string;
      affectedService?: string;
      severity?: import("../../domains/incident/IncidentSeverity.js").IncidentSeverity;
      reporterId: string;
      originChannelId?: string | null;
      originMessageTs?: string | null;
      idempotencyKey?: string;
      correlationId: string;
      actor: string;
      defaultCommanderId?: string;
      externalIdentities?:
        | ReadonlyMap<string, string>
        | readonly { provider: string; providerAccountId: string; externalIncidentId: string }[];
      trigger?: import("../../domains/investigation/Trigger.js").Trigger;
      slackClient?: import("../../slack/SlackChannelManager.js").ChannelClientLike;
    }): Promise<ProvisioningResult>;
  };
}

function serialize(incident: Incident): Record<string, unknown> {
  return { ...incident };
}

function toCoordinatorContext(req: Request): {
  teamId: string;
  actor: string;
  correlationId: string;
} {
  const identity = getRequestIdentity(req);
  return {
    teamId: identity.teamId,
    actor: identity.userId,
    correlationId: identity.correlationId,
  };
}

export function createIncidentsRouter(deps: IncidentsApiDeps): Router {
  const router = Router();
  const { coordinator } = deps;

  const fail = (res: Response, error: unknown): void => {
    if (error instanceof IncidentAuthorizationError) {
      res.status(403).json({ error: "forbidden", operation: error.operation });
      return;
    }
    if (error instanceof IncidentVersionConflictError) {
      res.status(409).json({
        error: "version conflict — reload the incident and retry",
        expectedVersion: error.expectedVersion,
        currentVersion: error.currentVersion,
      });
      return;
    }
    const withStatus = error as { status?: number; message?: string };
    if (withStatus?.status === 401) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const message = error instanceof Error ? error.message : "unknown error";
    if (/not found/i.test(message)) {
      res.status(404).json({ error: message });
      return;
    }
    if (/Invalid|required|Only |Cannot |already|No assignee/i.test(message)) {
      res.status(400).json({ error: message });
      return;
    }
    logger.error("IncidentsApi", "Failed", { reason: message });
    res.status(500).json({ error: "internal error" });
  };

  router.post("/", async (req: Request, res: Response) => {
    try {
      const a = toCoordinatorContext(req);
      const {
        title,
        description,
        affectedService,
        severity,
        incidentType,
        idempotencyKey: bodyIdempotencyKey,
        externalIdentities,
      } = req.body ?? {};
      if (!title || typeof title !== "string") {
        res.status(400).json({ error: "title is required" });
        return;
      }

      const headerIdempotencyKey = req.header("Idempotency-Key");
      if (headerIdempotencyKey && bodyIdempotencyKey !== undefined && bodyIdempotencyKey !== headerIdempotencyKey) {
        res.status(400).json({ error: "Idempotency-Key header and body idempotencyKey must match when both are provided" });
        return;
      }
      const rawIdempotencyKey = headerIdempotencyKey ?? bodyIdempotencyKey;
      if (typeof rawIdempotencyKey !== "string") {
        res.status(400).json({ error: "Idempotency-Key must be a string" });
        return;
      }
      const idempotencyKey = rawIdempotencyKey.trim();
      if (!idempotencyKey) {
        res.status(400).json({ error: "Idempotency-Key header (or idempotencyKey body field) is required" });
        return;
      }
      if (idempotencyKey.length > 200) {
        res.status(400).json({ error: "Idempotency-Key must be 200 characters or fewer" });
        return;
      }

      const parsed = severity !== undefined ? parseSeverity(severity) : undefined;
      if (severity !== undefined && !parsed) {
        res.status(400).json({ error: "invalid severity (critical|major|minor)" });
        return;
      }

      // The REST entry point must provision the same dedicated channel as the
      // Slack entry point. Resolve a workspace-scoped bot client rather than
      // silently creating an Incident without its channel.
      let slackClient: ChannelClientLike;
      try {
        slackClient = await deps.getSlackClient(a.teamId);
      } catch (error) {
        logger.warn("IncidentsApi", "SlackClientUnavailable", {
          teamId: a.teamId,
          reason: error instanceof Error ? error.message : String(error),
        });
        res.status(503).json({
          status: "RETRYABLE",
          error: "Slack workspace is not currently available; retry with the same Idempotency-Key",
          retryable: true,
        });
        return;
      }

      let normalizedExternalIdentities:
        | ReadonlyMap<string, string>
        | readonly { provider: string; providerAccountId: string; externalIncidentId: string }[]
        | undefined;
      if (externalIdentities !== undefined) {
        if (Array.isArray(externalIdentities)) {
          const valid = externalIdentities.every(
            (identity) =>
              identity &&
              typeof identity.provider === "string" &&
              typeof identity.providerAccountId === "string" &&
              typeof identity.externalIncidentId === "string",
          );
          if (!valid) {
            res.status(400).json({
              error: "externalIdentities entries require provider, providerAccountId, and externalIncidentId",
            });
            return;
          }
          normalizedExternalIdentities = externalIdentities;
        } else if (typeof externalIdentities === "object" && externalIdentities !== null) {
          const entries = Object.entries(externalIdentities);
          if (!entries.every(([, externalIncidentId]) => typeof externalIncidentId === "string")) {
            res.status(400).json({ error: "externalIdentities object values must be strings" });
            return;
          }
          normalizedExternalIdentities = new Map(entries as Array<[string, string]>);
        } else {
          res.status(400).json({ error: "externalIdentities must be an object or an array" });
          return;
        }
      }

      // Use the unified provisioning workflow (same as Slack /inc)
      const result = await deps.provisioningWorkflow.provision({
        teamId: a.teamId,
        title,
        description,
        incidentType,
        affectedService,
        ...(parsed ? { severity: parsed } : {}),
        reporterId: a.actor,
        correlationId: a.correlationId,
        actor: a.actor,
        idempotencyKey,
        ...(normalizedExternalIdentities ? { externalIdentities: normalizedExternalIdentities } : {}),
        slackClient,
      });

      if (result.status !== "COMPLETED") {
        const body = {
          status: result.status,
          error: result.error ?? "provisioning failed",
          ...(result.incidentId ? { incidentId: result.incidentId } : {}),
          ...(result.channelId ? { channelId: result.channelId } : {}),
          ...(result.investigationId ? { investigationId: result.investigationId } : {}),
          ...(result.failedStage ? { failedStage: result.failedStage } : {}),
        };

        if (result.status === "IN_PROGRESS" || result.status === "RETRYABLE") {
          const retryAfterMs = result.retryAfterMs ?? 1000;
          res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
          // 409: another worker owns this idempotency key right now.
          // 503: a previous attempt failed retryably; the same key may resume.
          res.status(result.status === "IN_PROGRESS" ? 409 : 503).json({ ...body, retryable: true });
          return;
        }
        if (result.status === "CONFLICT") {
          res.status(409).json(body);
          return;
        }
        res.status(500).json(body);
        return;
      }

      if (!result.incidentId) {
        res.status(500).json({ status: "FAILED", error: "provisioning completed without an incident" });
        return;
      }

      // Fetch the created incident for the response
      const incident = await coordinator.get(result.incidentId, a.teamId);
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.get("/", async (req: Request, res: Response) => {
    try {
      const a = toCoordinatorContext(req);
      const incidents = await coordinator.listOpen(a.teamId);
      res.json(incidents.map((i) => serialize(i as unknown as Parameters<typeof serialize>[0])));
    } catch (error) {
      fail(res, error);
    }
  });

  const load = async (req: Request): Promise<{ a: ReturnType<typeof toCoordinatorContext>; id: string }> => {
    const a = toCoordinatorContext(req);
    const id = String(req.params.id ?? "");
    if (!id) throw Object.assign(new Error("Missing id"), { status: 400 });
    return { a, id };
  };

  router.get("/:id", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.get(id, a.teamId);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.patch("/:id", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { title } = req.body ?? {};
      if (title === undefined) {
        res.status(400).json({ error: "nothing to update (title supported)" });
        return;
      }
      const incident = await coordinator.rename({ ...a }, id, String(title));
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/status", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const status = String(req.body?.status ?? "").toLowerCase() as IncidentStatus;
      if (!Object.values(IncidentStatus).includes(status)) {
        res.status(400).json({ error: "invalid status" });
        return;
      }
      const incident = await coordinator.changeStatus({ ...a }, id, status);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/severity", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const parsed = parseSeverity(req.body?.severity);
      if (!parsed) {
        res.status(400).json({ error: "invalid severity (critical|major|minor)" });
        return;
      }
      const incident = await coordinator.setSeverity({ ...a }, id, parsed);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/roles", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const role = parseRole(req.body?.role);
      const assignee = String(req.body?.assignee ?? "");
      if (!role || !assignee) {
        res.status(400).json({ error: "role and assignee are required" });
        return;
      }
      const incident = await coordinator.assignRole({ ...a }, id, role, assignee);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.delete("/:id/roles/:role", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const role = parseRole(req.params.role);
      if (!role) {
        res.status(400).json({ error: "invalid role" });
        return;
      }
      const incident = await coordinator.unassignRole({ ...a }, id, role);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/actions", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { title, description, assignee, priority } = req.body ?? {};
      if (!title) {
        res.status(400).json({ error: "title is required" });
        return;
      }
      const incident = await coordinator.createAction({ ...a }, id, {
        title: String(title),
        ...(description ? { description: String(description) } : {}),
        assignee: assignee ? String(assignee) : null,
        ...(priority ? { priority: String(priority) } : {}),
      });
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.patch("/:id/actions/:actionId", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.updateAction({ ...a }, id, String(req.params.actionId), {
        ...(req.body?.status ? { status: String(req.body.status).toUpperCase() as never } : {}),
        ...(req.body?.assignee !== undefined ? { assignee: req.body.assignee ? String(req.body.assignee) : null } : {}),
        ...(req.body?.title !== undefined ? { title: String(req.body.title) } : {}),
      });
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/follow-ups", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { title, description, assignee } = req.body ?? {};
      if (!title) {
        res.status(400).json({ error: "title is required" });
        return;
      }
      const incident = await coordinator.createFollowUp({ ...a }, id, {
        title: String(title),
        ...(description ? { description: String(description) } : {}),
        assignee: assignee ? String(assignee) : null,
      });
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.patch("/:id/follow-ups/:followUpId", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.updateFollowUp({ ...a }, id, String(req.params.followUpId), {
        ...(req.body?.status ? { status: String(req.body.status).toUpperCase() as never } : {}),
      });
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/updates", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { text, changed, nextUpdateInMinutes } = req.body ?? {};
      const body = text ?? changed;
      if (!body || typeof body !== "string") {
        res.status(400).json({ error: "text is required" });
        return;
      }
      const minutes =
        nextUpdateInMinutes === undefined || nextUpdateInMinutes === null
          ? null
          : Number(nextUpdateInMinutes);
      const incident = await coordinator.postUpdate(
        { ...a },
        id,
        {
          text: String(body),
          ...(minutes !== null && Number.isFinite(minutes) ? { nextUpdateInMinutes: minutes } : {}),
        },
      );
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.get("/:id/timeline", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.get(id, a.teamId);
      res.json(incident.timeline);
    } catch (error) {
      fail(res, error);
    }
  });

  router.get("/:id/activity", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.get(id, a.teamId);
      res.json(incident.activity);
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/escalations", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { toUser, toUsers, reason } = req.body ?? {};
      const targets = Array.isArray(toUsers) ? toUsers.map(String) : toUser ? [String(toUser)] : [];
      if (targets.length === 0 || !reason) {
        res.status(400).json({ error: "toUser (or toUsers array) and reason are required" });
        return;
      }
      let incident = await coordinator.get(id, a.teamId);
      for (const target of targets) {
        incident = await coordinator.escalate({ ...a }, id, target, String(reason));
      }
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/handover", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { newCommander } = req.body ?? {};
      if (!newCommander) {
        res.status(400).json({ error: "newCommander is required" });
        return;
      }
      const incident = await coordinator.handover({ ...a }, id, String(newCommander));
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/message-refs", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { channelId, messageTs, threadTs, author, text, permalink } = req.body ?? {};
      if (!channelId || !messageTs || !author) {
        res.status(400).json({ error: "channelId, messageTs, author are required" });
        return;
      }
      const incident = await coordinator.addMessageRef({ ...a }, id, {
        channelId: String(channelId),
        messageTs: String(messageTs),
        threadTs: threadTs ? String(threadTs) : null,
        author: String(author),
        text: String(text ?? ""),
        permalink: permalink ? String(permalink) : null,
      });
      res.status(201).json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/resolve", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { summary, affectedService, mitigation } = req.body ?? {};
      if (!summary) {
        res.status(400).json({ error: "summary is required" });
        return;
      }
      const incident = await coordinator.resolve(
        { ...a },
        id,
        {
          summary: String(summary),
          ...(affectedService ? { affectedService: String(affectedService) } : {}),
          ...(mitigation ? { mitigation: String(mitigation) } : {}),
        },
      );
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/cancel", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { reason } = req.body ?? {};
      if (!reason) {
        res.status(400).json({ error: "reason is required" });
        return;
      }
      const incident = await coordinator.cancel({ ...a }, id, String(reason));
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/close", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const incident = await coordinator.close({ ...a }, id);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/acknowledge", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const rawRole = req.body?.role;
      const role = rawRole === undefined ? IncidentRole.IncidentCommander : parseRole(rawRole);
      if (!role) {
        res.status(400).json({ error: "invalid role" });
        return;
      }
      const incident = await coordinator.acknowledgeRole({ ...a }, id, role);
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  router.post("/:id/link", async (req: Request, res: Response) => {
    try {
      const { a, id } = await load(req);
      const { channelId, channelName } = req.body ?? {};
      if (!channelId) {
        res.status(400).json({ error: "channelId is required" });
        return;
      }
      const incident = await coordinator.linkChannel(
        { ...a },
        id,
        String(channelId),
        channelName ? String(channelName) : String(channelId),
      );
      res.json(serialize(incident));
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}
