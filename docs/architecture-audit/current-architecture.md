# RunbookAI Architecture Audit: Current State

## Overview

This document describes the actual implemented architecture of the RunbookAI repository, based on inspection of source code, models, and tests.

---

## Repository Structure

```
backend/
├── api/                          # REST API routes
│   ├── incidents.routes.ts       # Legacy incident endpoints
│   └── teamConfig.routes.ts      # Team configuration
├── domains/                      # Domain layer (pure business logic)
│   ├── incident/                 # LEGACY domain (parallel to Investigation)
│   │   ├── Incident.ts          # Incident aggregate (different from Investigation)
│   │   ├── IncidentCoordinator.ts # State machine for Incident
│   │   ├── IncidentStatus.ts    # Incident states (detected→closed)
│   │   └── IncidentRepository.ts
│   ├── investigation/            # CURRENT domain (Investigation aggregate)
│   │   ├── Investigation.ts     # Investigation aggregate root
│   │   ├── InvestigationService.ts # Orchestration layer
│   │   ├── InvestigationStatus.ts # 9-state lifecycle
│   │   └── InvestigationRepository.ts # Persistence interface
│   └── trigger/                  # Trigger layer for Slack events
│       ├── TriggerRegistry.ts
│       ├── TriggerFactory.ts
│       ├── TriggerValidator.ts
│       ├── TriggerDispatcher.ts
│       └── adapters/            # Slack event adapters
├── handlers/                     # Event handlers
│   ├── SlackHandlers.ts         # Main Slack event routing
│   ├── SlackCardHandler.ts      # Investigation card management
│   ├── TimelineHandler.ts       # Timeline and audit handling
│   └── AuditEventHandler.ts   # Audit logging
├── infrastructure/               # Implementation details
│   ├── MongoInvestigationRepository.ts
│   ├── MongoIncidentRepository.ts
│   ├── MongoTimelineRepository.ts
│   ├── InProcessEventBus.ts
│   └── MongoJobStore.ts
├── models/                       # Mongoose schemas
│   ├── Investigation.model.ts   # Investigation schema
│   ├── Incident.model.ts        # Legacy Incident schema
│   └── ...
├── services/                     # Application services
│   ├── aiEngine.ts              # AI runbook generation
│   ├── QuestionAnsweringService.ts
│   ├── MentionIntentDetector.ts
│   ├── TimelineService.ts
│   └── slackReader.ts           # Evidence collection
├── slack/                        # Slack-specific integration
│   ├── SlackGateway.ts          # Job queue for durable operations
│   ├── IncidentSlackHandlers.ts # Legacy incident handlers
│   └── incidentJobs.ts          # Background job implementations
└── index.ts                      # Application entry point

frontend/ (if exists)
```

---

## Component Responsibilities

### Domain Layers

| Component | Responsibility |
|-----------|---------------|
| **Investigation** | Current incident management (active development) |
| **Incident** | Legacy incident model (parallel implementation) |
| **Trigger** | Slack event parsing and validation (Bolt → Trigger objects) |

### Flow Architecture

```
┌─────────────────┐
│  Slack Events   │ (app_mention, slash, shortcut)
└────────┬────────┘
         ▼
┌─────────────────┐
│ SlackHandlers.ts│ Routes events by type
└────────┬────────┘
         ▼
┌─────────────────┐
│ Trigger Layer   │ Adapter → Factory → Validator → Dispatcher
│ (domains/trigger)                                  │
└────────┬────────┘
         ▼
┌─────────────────┐
│InvestigationService│ createInvestigation() or createOrAssociate()
│ (domains/investigation)                           │
└────────┬────────┘
         ▼
┌─────────────────┐
│  Investigation  │ ← Aggregate Root
│    (Entity)     │   ID: UUID
└────────┬────────┘
         ▼
┌─────────────────┐
│   Repository    │ MongoDB persistence
└────────┬────────┘
         ▼
┌─────────────────┐
│   Event Bus     │ Domain event publication
└─────────────────┘
```

---

## Investigation Lifecycle

From `backend/domains/investigation/InvestigationStatus.ts`:

```
Draft 
  ├─→ CollectingEvidence (via beginEvidenceCollection/start())
  │      ├─→ Analyzing (via beginAnalysis())
  │      │      ├─→ GeneratingFindings
  │      │             └─→ Resolved (HUMAN ACTION)
  │      │                        ├─→ GeneratingRunbook
  │      │                        │      └─→ WaitingApproval
  │      │                        │             └─→ Completed
  │      │                        │                      └─→ Archived
  │      │                        └─→ CollectingEvidence (reopen)
  │      └─→ Resolved (direct from CollectingEvidence/Analyzing)
  └─→ Resolved (can skip evidence collection)
```

**States**: Draft, CollectingEvidence, Analyzing, GeneratingFindings, Resolved, GeneratingRunbook, WaitingApproval, Completed, Archived

---

## Slack Event Flows

### Entry Points (from `backend/handlers/SlackHandlers.ts`)

1. **Slash Command `/investigate`** (line 82-104)
   - Creates NEW investigation always
   - No channel lookup

2. **@Mention** (line 111-166)
   - Intent detection: `/investigate` → create, questions → QA, `resolve` → resolve, etc.
   - Association logic in `InvestigationService.createOrAssociateInvestigation()`

3. **Message Shortcut** `investigate_with_runbookai` (line 399-458)
   - Creates or reuses investigation
   - Same association logic as mentions

### Association Logic (from `InvestigationService.ts` lines 134-200)

```
Matching order for REUSE:
1. teamId + channelId + threadTs → exact thread
2. teamId + channelId → any thread in channel  
3. same user within 30 minutes → recent_user

If multiple candidates: prompt user to choose
If none: create new investigation
```

---

## Persistence Architecture

### Investigation Schema (`backend/models/Investigation.model.ts`)

```typescript
{
  _id: string (UUID),
  organizationId?: string,
  title: string,
  description: string,
  severity: string,
  status: string,
  trigger: { id, source, type, actor, payload, timestamp, metadata },
  createdBy: string,
  createdAt: Date,
  updatedAt: Date,
  startedAt?: Date,
  completedAt?: Date,
  resolvedBy?: string,
  resolvedAt?: Date,
  reopenedBy?: string,
  reopenedAt?: Date,
  affectedServices: string[],
  tags: string[],
  evidenceIds: string[],
  findingIds: string[],
  runbookId?: string,
  reportId?: string,
  timelineEventIds: string[],
  metadata: Record<string, unknown>  // Slack association lives here
}
```

### Indexes (from schema lines 76-81)
- `{ status: 1 }` - status queries
- `{ createdAt: -1 }` - recent investigations
- `{ organizationId: 1 }` - org filtering  
- `{ "metadata.teamId": 1, "metadata.channelId": 1 }` - channel lookup
- `{ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1 }` - thread lookup
- `{ "metadata.slackChannelId": 1 }` - INCONSISTENT with above (BUG?)

---

## Slack Conversation Association

### Stored in `metadata` field:
- `teamId` - Slack workspace ID
- `channelId` - Slack channel ID  
- `threadTs` - Thread timestamp (empty string for main channel)
- `rootMessageTs` - Original trigger message timestamp

### Queries (from `MongoInvestigationRepository.ts`):
- `findBySlackChannel(channelId)` → uses **INCONSISTENT** field `metadata.slackChannelId`
- `findReusableBySlackThread(teamId, channelId, threadTs)` → uses `metadata.teamId`, `metadata.channelId`, `metadata.threadTs`

**CRITICAL GAP**: Inconsistent field usage between `slackChannelId` and `channelId`.

---

## AI Processing Flow

### Question Answering (`services/QuestionAnsweringService.ts`)
- Read-only, never creates/modifies investigations
- Answers based on investigation context

### Runbook Generation (via `/github/webhook`)
- Triggered by merged hotfix PRs
- Generates runbook content
- Posts to GitHub PR

---

## Event Sourcing

### Event Bus (`infrastructure/InProcessEventBus.ts`)
- In-memory pub/sub for domain events
- Event handlers subscribed to `*` (all events)

### Domain Events (`domains/investigation/InvestigationEvents.ts`)
```
InvestigationCreated, StatusChanged, EvidenceAdded, FindingAdded,
ConversationAssociated, Timeline entries, etc.
```

---

## Diagrams

### Timeline vs Evidence vs Audit

```
┌─────────────────────────────────────────────────────────┐
│                    TIMELINE                                │
│  (Curated events, human + automated)                     │
│  - InvestigationCreated                                    │
│  - StatusChanged                                           │
│  - ConversationAssociated                                  │
│  - EvidenceAdded                                           │
│  - FindingAdded                                            │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│                    EVIDENCE                                │
│  (Source data, immutable)                                  │
│  - Slack messages (via slackReader.ts)                    │
│  - GitHub events                                          │
│  - Alerts                                                 │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│                    AUDIT TRAIL                             │
│  (Who changed what, when)                                  │
│  - AuditEventHandler.ts logs all domain events           │
│  - Stored in AuditLogModel                                │
└─────────────────────────────────────────────────────────┘
```

---

## Key Technical Details

### Idempotency
- Trigger factory checks for required fields
- Repository queries use indexed fields for fast lookup
- Event deduplication: `message_ts` tracking in MongoIncidentRepository (legacy)

### Slack Gateway
- `SlackGateway.ts` - Durable job queue for Slack operations
- Jobs: declare, update, role, action, followup, escalate, handover, resolve, cancel, close, rename, link, accept

### Testing Patterns
- Unit tests in `backend/test/`
- Memory repositories for fast unit tests
- E2E tests for integration verification