# RunbookAI Architecture Audit: Slack Integration

## Overview

The Slack integration follows a durable, event-driven architecture designed for reliability and at-least-once processing guarantees. Events are received via Bolt for JavaScript and processed through multiple layers.

---

## Event Flow Architecture

```
┌─────────────────┐
│  Slack Events   │ (app_mention, slash, block_action, view_submission)
└────────┬────────┘
         │
         ▼
┌──────────────────────────────────┐
│  Bolt for JavaScript (Receiver)  │
│  - SocketModeReceiver            │
│  - Verifies signatures, timestamps│
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  SlackHandlers.ts (Entry Point)  │
│  - Routes by event type          │
│  - Fast ACK                      │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  Trigger Layer (domains/trigger) │
│  - Adapter normalizes to Trigger │
│  - Factory validates             │
│  - Dispatcher routes           │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  InvestigationService /           │
│  IncidentCoordinator             │
│  - Association logic             │
│  - Authorization               │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  SlackGateway (Job Queue)        │
│  - Idempotency claim            │
│  - Durable job persistence       │
│  - Background processing         │
└────────┬─────────────────────────┘
         │
         ▼
┌──────────────────────────────────┐
│  IncidentJobs.ts (Workers)       │
│  - Runs durable operations       │
│  - Updates Slack UI              │
└──────────────────────────────────┘
```

---

## Entry Points and Handlers

### 1. Slash Command: `/investigate` (`backend/handlers/SlackHandlers.ts:111-166`)

| Aspect | Detail |
|--------|--------|
| **Handler** | `bolt.command("/investigate", ...)` |
| **Intent Detection** | `MentionIntentDetector` classifies text (`investigate`, `resolve`, `question`, etc.) |
| **Create Flow** | `InvestigationService.createInvestigation()` |
| **Association Flow** | `InvestigationService.createOrAssociateInvestigation()` |
| **Response** | Ephemeral message with investigation status |

**Key Code (lines 82-104)**:
```typescript
// Creates NEW investigation ALWAYS - no Slack channel context used
case "investigate":
  return {
    type: "create",
    investigation: await this.investigationService.createInvestigation({...}),
  };
```

### 2. Slash Command: `/inc` (Legacy - `backend/slack/IncidentSlackHandlers.ts:124-282`)

| Aspect | Detail |
|--------|--------|
| **Subcommand** | `/inc` (declare), `/inc update`, `/inc status`, `/inc resolve`, etc. |
| **Command Handler** | `registerIncCommand()` |
| **UI Flow** | Modal forms for declare, update, resolve |
| **Background Jobs** | `enqueueIncidentJob()` for durable operations |

### 3. App Mentions (`backend/handlers/SlackHandlers.ts:166-255`)

| Aspect | Detail |
|--------|--------|
| **Event** | `app_mention` with `@RunbookAI` text |
| **Intent Detection** | `MentionIntentDetector` (services/MentionIntentDetector.ts) |
| **Routing** | Based on intent: `investigate` → create, `resolve` → resolve, `question` → QA |

**Intent Types**:
- `investigate` → `InvestigationService.createOrAssociate()`
- `resolve` → `InvestigationService.resolveInvestigation()`
- `question` → `QuestionAnsweringService.answer()` (read-only)
- `reopen` → `InvestigationService.reopenInvestigation()`
- `help` → Static help text

### 4. Message Shortcuts (`backend/slack/IncidentSlackHandlers.ts:655-696`)

| Shortcut | Purpose |
|----------|---------|
| `create_incident` | Opens `/inc` form pre-filled with context |
| `add_to_timeline` | Adds selected message to incident timeline |

### 5. Block Actions (`backend/slack/IncidentSlackHandlers.ts:297-448`)

Button actions on the incident control message:
- `status` → Shows incident details
- `roles` → Opens role assignment modal
- `update` → Opens update modal
- `action` → Opens action creation modal
- `timeline` → Shows timeline
- `resolve` → Opens resolution modal
- `close` → Closes incident
- `accept` → Acknowledges role assignment

---

## Association Logic (Investigation Domain)

Located in `backend/domains/investigation/InvestigationService.ts:134-200`.

### Matching Algorithm for Conversation Association

```
Matching order for REUSE:
1. teamId + channelId + threadTs → exact thread
2. teamId + channelId → any thread in channel  
3. same user within 30 minutes → recent_user

If multiple candidates: prompt user to choose
If none: create new investigation
```

### Implementation Details

| Step | Implementation |
|------|----------------|
| Thread-first | `findReusableBySlackThread(teamId, channelId, threadTs)` |
| Channel fallback | `findReusableBySlackChannel(teamId, channelId)` |
| User fallback | Linear scan of open investigations for same user |

---

## SlackGateway - Durable Processing

Located at `backend/slack/SlackGateway.ts`.

### Key Features

| Feature | Implementation |
|---------|----------------|
| **Delivery Deduplication** | `acceptDelivery(teamId, eventId, kind)` claims first delivery, rejects duplicates |
| **Job Persistence** | `GatewayStore` interface; jobs persisted before execution |
| **Retry Logic** | Exponential backoff (1s base), 3 max attempts |
| **Rate Limit Handling** | `isRateLimit()` detects 429 and `retry_after` |
| **Recovery** | `recover()` replays jobs after crash; periodic sweep |

### Job Lifecycle

```
Slack Event → Bolt Handler → acceptDelivery() → ACK
                                    ↓
                           enqueueIncidentJob() → Job Store
                                    ↓
                           Background Worker (drain queue)
                                    ↓
                          runIncidentJob() → Coordinator
                                    ↓
                           Slack API (post/update)
```

### Idempotency Key Pattern

Jobs use structured idempotency keys:
- `declare:${teamId}:${userId}:${view.id}`
- `update:${incidentId}:${job.key}`
- `link:${targetId}:${channelId}:${command.trigger_id}`

---

## Slack Models and Persistence

### Investigation Model (`backend/models/Investigation.model.ts`)

Stored in MongoDB with Mongoose:

```typescript
{
  _id: string (UUID),
  organizationId?: string,
  title: string,
  description: string,
  severity: string,
  status: string,
  trigger: { id, source, type, actor, payload, timestamp, metadata },
  // ... plus metadata for Slack association
  metadata: {
    teamId: string,      // Slack workspace ID
    channelId: string,   // Slack channel ID
    threadTs: string,    // Thread timestamp
    rootMessageTs: string // Original trigger message
  }
}
```

### Indexes (from schema lines 76-81)

```javascript
{ status: 1 }                           // status queries
{ createdAt: -1 }                        // recent investigations
{ organizationId: 1 }                   // org filtering
{ "metadata.teamId": 1, "metadata.channelId": 1 }  // channel lookup
{ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1 }  // thread lookup
```

---

## Slack Control Message

The incident/investigation control message displays key information:

```
*Incident Title*
Status: in_progress
Severity: P1
Description: ...

Commander: @user
Updates: posted 3, actions 2, follow-ups 1

Timeline:
• Incident declared
• Status changed: detected → investigating
• ...
```

Rendered using Block Kit via `buildIncidentDetailsBlocks()` and `buildTimelineBlocks()` from `SlackControlMessage.ts`.

---

## Issues and Observations

### 1. Field Inconsistency in Association

**File**: `backend/infrastructure/MongoInvestigationRepository.ts`

**Problem**: Two different metadata fields are used for Slack channel association:
- `findBySlackChannel(channelId)` uses `metadata.slackChannelId` (INCONSISTENT)
- `findReusableBySlackThread()` uses `metadata.channelId` (CONSISTENT)

```typescript
// MongoInvestigationRepository.ts line 68-71
async findBySlackChannel(channelId: string): Promise<Investigation | null> {
  return this.model.findOne({ "metadata.slackChannelId": channelId });  // WRONG FIELD
}

async findReusableBySlackThread(teamId: string, channelId: string, threadTs: string | null): Promise<Investigation | null> {
  return this.model.findOne({ ...}); // uses metadata.channelId
```

**Impact**: Channel-first lookups will always fail to find investigations, potentially creating duplicates.

### 2. Status Label Rendering

**File**: `backend/domains/incident/IncidentStatus.ts:49-52`

```typescript
export function incidentStatusLabel(status: IncidentStatus): string {
  if (status === IncidentStatus.Mitigating) return "Fixing";
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
```

Note: `Mitigating` is renamed to "Fixing" for UI display. The Investigation statuses don't have this mapping.

### 3. Dual Event Emission

Both `Incident` and `Investigation` domains emit timeline entries. An investigation linked to an incident could show duplicate events if both domains emit for the same action.

### 4. Authority Blurred

`QuestionAnsweringService` and `InvestigationService` both handle Slack events but have distinct permissions:
- QuestionAnswering: Read-only
- InvestigationService: State mutations

However, both routes through similar Slack handlers, making permission boundaries less visible in the trigger layer.

---

## Testing Coverage

| Component | Test File | Purpose |
|-----------|-----------|---------|
| MentionAdapter | `SlackMentionAdapter.test.ts` | Parses `@RunbookAI investigate` text |
| Association | `InvestigationAssociation.test.ts` | Association algorithm, duplicate prevention |
| Incident Status | `IncidentStatus.test.ts` | State transition matrix |
| Investigation | `Investigation.test.ts` | Aggregate invariants |

---

## Diagrams

### Event Processing Pipeline

```
                    ┌────────────────────────────────────────┐
                    │           Slack Workspace              │
                    │  (Events: app_mention, slash, etc.)    │
                    └─────────────────┬──────────────────────┘
                                      │
                                      ▼
                    ┌────────────────────────────────────────┐
                    │     Bolt for JavaScript                │
                    │   - SocketModeReceiver                 │
                    │   - Signature verification           │
                    │   - Timestamp freshness check (5 min)  │
                    └─────────────────┬──────────────────────┘
                                      │
                                      ▼
                    ┌────────────────────────────────────────┐
                    │     SlackHandlers.ts                   │
                    │   - Routes by event type               │
                    │   - Acknowledge quickly                │
                    └─────────────────┬──────────────────────┘
                                      │
                                      ▼
                    ┌────────────────────────────────────────┐
                    │     Trigger Layer                        │
                    │   - Adapter (normalize to Trigger)     │
                    │   - Factory (validate)                 │
                    │   - Dispatcher (route to service)      │
                    └─────────────────┬──────────────────────┘
                                      │
                        ┌─────────────┴─────────────┐
                        ▼                           ▼
          ┌─────────────────────────┐   ┌─────────────────────────┐
          │ InvestigationService  │   │  IncidentCoordinator  │
          │ (new domain)          │   │  (legacy)             │
          │ - Associate threads   │   │ - Authorize           │
          │ - Idempotent create   │   │ - Persist             │
          └──────────┬────────────┘   └──────────┬────────────┘
                     │                           │
                     └─────────────┬─────────────┘
                                   ▼
                    ┌────────────────────────────────────────┐
                    │     SlackGateway                       │
                    │   - Dedupe via ID                        │
                    │   - Queue for durable work               │
                    └─────────────────┬──────────────────────┘
                                      │
                                      ▼
                    ┌────────────────────────────────────────┐
                    │     IncidentJobs.ts                      │
                    │   - Run background operations          │
                    │   - Update Slack UI                    │
                    └────────────────────────────────────────┘
```