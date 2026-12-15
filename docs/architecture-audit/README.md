# RunbookAI Architecture Audit

This is the complete read-only architecture audit of the RunbookAI repository.

**Date**: December 2, 2026  
**Scope**: Backend TypeScript application with MongoDB and Slack integration  
**Method**: Source code inspection, model analysis, flow tracing

---

## Documents

| Document                                                                             | Purpose                                                  |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| **[README.md](./README.md)**                                                         | This index                                               |
| **[current-architecture.md](./current-architecture.md)**                             | Structural overview of the codebase                      |
| **[domain-investigation.md](./domain-investigation.md)**                             | Deep dive into the Investigation aggregate and lifecycle |
| **[slack-integration-audit.md](./slack-integration-audit.md)**                       | Slack event flow, handlers, and association logic        |
| **[persistence-and-concurrency.md](./persistence-and-concurrency.md)**               | MongoDB schema, idempotency, and OCC analysis            |
| **[audit-findings-and-recommendations.md](./audit-findings-and-recommendations.md)** | Critical issues and prioritized fixes                    |

---

## Quick Start: Architecture Overview

### System Context

```
┌─────────────────┐
│  Slack Events   │ (app_mention, slash, block_action)
└────────┬────────┘
         │
         ▼
┌──────────────────────────────────┐
│  Bolt for JavaScript             │
│  (SocketModeReceiver)            │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  SlackHandlers.ts (Entry Point)  │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  Trigger Layer                   │
│  Adapter → Factory → Validator   │
└────────┬─────────────────────────┘
         │
         ├──────────────────────────────────────┐
         │                                      │
         ▼                                      ▼
┌──────────────────────┐           ┌──────────────────────┐
│ InvestigationService │           │ IncidentCoordinator  │
│ (NEW domain)         │           │ (LEGACY domain)      │
└────────┬─────────────┘           └────────┬─────────────┘
         │                                    │
         │                                    │
         ▼                                    ▼
┌───────────────────────────────────────────────────────┐
│           SlackGateway (Durable Queue)                 │
│   - Idempotency claim                                  │
│   - Job persistence                                   │
│   - Retry with backoff                                 │
└───────────────────────┬───────────────────────────────┘
                        │
                        ▼
┌──────────────────────────────────┐
│  IncidentJobs.ts (Workers)        │
│  - Declate, Update, Resolve, etc│
└──────────────────────────────────┘
```

### Key Data Models

| Collection             | Purpose             | Key Fields                                                                      |
| ---------------------- | ------------------- | ------------------------------------------------------------------------------- |
| `investigations`       | AI analysis records | `id`, `status`, `trigger`, `evidenceIds`, `findingIds`, `runbookId`, `metadata` |
| `incidents`            | Human coordination  | `id`, `status`, `channelId`, `currentRoles`, `actions`, `timeline`, `version`   |
| `slackProcessedEvents` | Idempotency         | `teamId`, `eventId`, `createdAt` (TTL 14d)                                      |
| `incidentJobs`         | Job queue           | `op`, `params`, `status`, `attempts`, `notBefore`                               |
| `auditLog`             | Audit trail         | `actor`, `action`, `incidentId`, `at`                                           |

---

## Critical Findings Summary

| #   | Finding                                                                    | Severity | Status  |
| --- | -------------------------------------------------------------------------- | -------- | ------- |
| 1   | Channel lookup uses wrong metadata field (`slackChannelId` vs `channelId`) | Critical | Unfixed |
| 2   | Investigation domain has no optimistic concurrency control                 | High     | Unfixed |
| 3   | Investigation creation lacks idempotency protection                        | High     | Unfixed |
| 4   | Dual domain event emission risk                                            | Medium   | Unfixed |
| 5   | AI vs Human authority boundary unclear                                     | Medium   | Unfixed |
| 6   | In-process EventBus loses events on restart                                | Medium   | Unfixed |

---

## Key Recommendations

### Immediately Address

1. Fix `MongoInvestigationRepository.findBySlackChannel()` to use `metadata.channelId`
2. Add `version` field to Investigation model and implement OCC
3. Add idempotency keys to Investigation creation

### Short-term

4. Add unique compound index for association race protection
5. Consider durable event storage

### Long-term

6. Consolidate event emission between domains
7. Define explicit AI vs human permission model

---

## Domain Status

| Domain            | Status     | Primary User | Notes                                       |
| ----------------- | ---------- | ------------ | ------------------------------------------- |
| **Incident**      | Production | Humans       | Mature, tested, full feature set            |
| **Investigation** | Production | AI + Humans  | Newer, faster, lacks some Incident features |

---

## File Map

```
backend/
├── api/
│   └── *.routes.ts                    # REST endpoints
├── domains/
│   ├── incident/                     # Legacy coordination domain
│   │   ├── Incident.ts              # Aggregate root
│   │   ├── IncidentStatus.ts      # 8-state lifecycle
│   │   ├── IncidentCoordinator.ts  # Sole mutator
│   │   └── IncidentRepository.ts  # Persistence interface
│   ├── investigation/               # New AI domain
│   │   ├── Investigation.ts       # Aggregate root
│   │   ├── InvestigationStatus.ts # 9-state lifecycle
│   │   ├── InvestigationService.ts # Orchestration
│   │   └── InvestigationRepository.ts # Persistence interface
│   └── trigger/                     # Slack event parsing
│       ├── TriggerRegistry.ts
│       ├── TriggerFactory.ts
│       └── adapters/
├── handlers/
│   ├── SlackHandlers.ts             # Main entry router
│   ├── IncidentTimelineHandler.ts   # Timeline builder
│   └── AuditEventHandler.ts         # Event logger
├── infrastructure/
│   ├── MongoInvestigationRepository.ts
│   ├── MongoIncidentRepository.ts
│   ├── InProcessEventBus.ts
│   └── MongoJobStore.ts
├── models/
│   ├── Investigation.model.ts       # Schema
│   ├── Incident.model.ts            # Schema
│   └── IncidentOps.model.ts         # Idempotency, jobs, audit
├── services/
│   ├── aiEngine.ts                  # Runbook generation
│   ├── QuestionAnsweringService.ts  # Q&A flow
│   ├── TimelineService.ts           # Event collection
│   └── MentionIntentDetector.ts     # Intent classification
└── slack/
    ├── SlackGateway.ts              # Durable job queue
    ├── IncidentSlackHandlers.ts     # Legacy handlers
    └── incidentJobs.ts              # Job implementations
```

---

## Testing

| Test File                                       | Purpose                                     |
| ----------------------------------------------- | ------------------------------------------- |
| `backend/test/InvestigationAssociation.test.ts` | Association algorithm, duplicate prevention |
| `backend/test/Investigation.test.ts`            | Investigation aggregate invariants          |
| `backend/test/IncidentStatus.test.ts`           | State transition matrix                     |

---

## Notes

- This audit is **read-only** - no code was modified
- All findings are based on source inspection at the time of analysis
- The repository maintains both Incident and Investigation domains in parallel
- Git status showed no changes to application code (only untracked docs)

---

## Export

All documents are standalone Markdown files. Copy as needed for further analysis or integration into documentation systems.
