# RunbookAI Architecture Audit: Persistence and Concurrency

## Overview

This document analyzes the persistence layer implementation, focusing on data modeling, idempotency, optimistic concurrency control (OCC), and potential failure modes.

---

## MongoDB Collections

### 1. investigations
**Model**: `backend/models/Investigation.model.ts`  
**Purpose**: Stores the Investigation aggregate.

| Field | Type | Description |
|-------|------|-------------|
| `_id` | String (UUID) | Aggregate identity |
| `organizationId` | String | Optional org context |
| `title`, `description`, `severity`, `status` | String | Core fields |
| `trigger` | Object | Source, type, actor, payload, timestamp |
| `createdBy`, `createdAt`, `updatedAt` | String/Date | Auditing |
| `resolvedBy`, `resolvedAt`, `reopenedBy`, `reopenedAt` | String/Date | Resolution tracking |
| `affectedServices` | String[] | Services impacted |
| `tags` | String[] | User-defined tags |
| `evidenceIds`, `findingIds` | String[] | Reference to collected data |
| `runbookId`, `reportId` | String | Generated artifacts |
| `timelineEventIds` | String[] | Timeline entries |
| `metadata` | Object | Slack association (`teamId`, `channelId`, `threadTs`) |

**Indexes**:
```javascript
{ status: 1 }                                     // status queries
{ createdAt: -1 }                                   // recent investigations
{ organizationId: 1 }                               // org filtering
{ "metadata.teamId": 1, "metadata.channelId": 1 }   // channel lookup
{ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1 } // thread lookup
{ "metadata.slackChannelId": 1 }  // BUG: Inconsistent field usage (see section below)
```

---

### 2. incidents
**Model**: `backend/models/Incident.model.ts`  
**Purpose**: Legacy incident coordination with comprehensive audit trail.

| Field | Type | Description |
|-------|------|-------------|
| `_id` | String (UUID) | Incident identity |
| `teamId` | String | Required, unique per workspace |
| `title`, `description`, `incidentType`, `affectedService` | String | Incident details |
| `severity`, `status` | String | Severity and lifecycle state |
| `channelId`, `channelName`, `channelPermalink` | String | Slack channel context |
| `originChannelId`, `originMessageTs`, `controlMessageTs` | String | Message references |
| `reporterId` | String | Who declared |
| `currentRoles`, `roleHistory` | Object | Role assignments |
| `participants`, `updates`, `actions`, `followUps` | Arrays | Incident work items |
| `escalations` | Array | Escalation records |
| `messageRefs`, `timeline`, `activity` | Arrays | Audit trail |
| `transitions`, `severityHistory` | Arrays | State changes |
| `resolution`, `cancelInfo`, `closeInfo` | Object | Closure data |
| `investigationId` | String | Links to Investigation |
| `version` | Number | Optimistic concurrency (starts at 1) |
| `idempotencyKey` | String | For duplicate prevention |

**Indexes**:
```javascript
{ teamId: 1, status: 1 }                                  // team open incidents
{ teamId: 1, channelId: 1 } { sparse: true }            // channel lookup
{ teamId: 1, createdAt: -1 }                             // recent incidents
{ teamId: 1, idempotencyKey: 1 } { sparse: true }       // idempotency check
```

---

### 3. slackProcessedEvents
**Model**: `backend/models/IncidentOps.model.ts:7-20`  
**Purpose**: Idempotency store for Slack delivery deduplication.

| Field | Type | Description |
|-------|------|-------------|
| `_id` | String (UUID) | Unique key |
| `teamId` | String | Required, workspace ID |
| `eventId` | String | Slack event_id or custom idempotency key |
| `kind` | String | "mutation" or event type |
| `createdAt` | Date | TTL: 14 days |

**Index**:
```javascript
{ teamId: 1, eventId: 1 } { unique: true }
```

---

### 4. incidentJobs
**Model**: `backend/models/IncidentOps.model.ts:44-65`  
**Purpose**: Durable job queue for Slack operations.

| Field | Type | Description |
|-------|------|-------------|
| `_id` | String | Job key (unique) |
| `teamId` | String | Required |
| `op` | String | Operation type |
| `params` | Mixed | Serializable params |
| `status` | String | pending/inflight/done/failed |
| `attempts` | Number | Retry counter |
| `notBefore` | Date | Retry scheduling |
| `leaseExpires` | Date | Lease for distributed workers |
| `error` | String | Error message if failed |

**Indexes**:
```javascript
{ status: 1, notBefore: 1, createdAt: 1 }  // pick due jobs
{ status: 1, leaseExpires: 1 }            // reclaim leased jobs
{ updatedAt: 1 } { expireAfterSeconds: 86400 }  // TTL for completed
```

---

### 5. auditLog
**Model**: `backend/models/IncidentOps.model.ts:22-37`  
**Purpose**: Append-only audit log.

| Field | Type | Description |
|-------|------|-------------|
| `_id` | String (UUID) | Unique key |
| `teamId` | String | Required |
| `incidentId` | String | Optional link |
| `actor` | String | User who performed action |
| `action` | String | Action type |
| `at` | Date | Timestamp |
| `metadata` | Mixed | Event-specific context |

**Index**: `{ teamId: 1, incidentId: 1, at: 1 }`

---

## Idempotency Implementation

### Slack Gateway Level
`backend/slack/SlackGateway.ts` implements idempotency at the delivery boundary:

1. **First Delivery Claim**: `acceptDelivery(teamId, eventId, kind)` attempts to create a `slackProcessedEvents` row.
2. **Duplicate Rejection**: On duplicate key error, returns `false`.
3. **Job-level Idempotency**: Jobs use structured keys like `declare:${teamId}:${userId}:${view.id}`.

### Incident Declaration Level
`IncidentCoordinator.declare()`:

```typescript
if (params.idempotencyKey) {
  const existing = await this._repo.findByIdempotencyKey(params.teamId, params.idempotencyKey);
  if (existing) return existing;  // Idempotent return
  await this._idempotency.claim(params.teamId, params.idempotencyKey);
}
```

### Gap: Investigation Create Missing Idempotency

The `InvestigationService.createInvestigation()` does NOT have explicit idempotency key handling. The association fallback (`createOrAssociate`) uses thread/channel matching but doesn't prevent race conditions if two users in the same thread trigger simultaneously.

---

## Optimistic Concurrency Control (OCC)

### Incident Domain (Implemented)
**Files**: `backend/domains/incident/Incident.ts:203`, `backend/infrastructure/MongoIncidentRepository.ts:163-184`

```typescript
// Update with version check
const updated = await IncidentModel.findOneAndUpdate(
  { _id: incident.id, $or: [{ version: expected }, { version: { $exists: false } }] },
  { $set: { ...doc, version: expected + 1 } },
  { new: true }
);
if (!updated) {
  throw new IncidentVersionConflictError(incident.id, expected, currentVersion);
}
```

**Coordinator Retry Logic** (`IncidentCoordinator.ts:149-194`):
- On `IncidentVersionConflictError`, the `mutate()` method reloads the incident and retries once.
- Validates state is still valid for the operation.

### Investigation Domain (Not Implemented)
**File**: `backend/infrastructure/MongoInvestigationRepository.ts:96-103`

```typescript
async update(investigation: Investigation): Promise<Investigation> {
  await InvestigationModel.findByIdAndUpdate(investigation.id, { $set: toDocument(investigation) }, { upsert: true });
  return investigation;
}
```

**Critical Gap**: The Investigation repository does NOT implement OCC. No version field exists in `Investigation.model.ts`, and no retry logic exists in `InvestigationService`.

---

## Concurrency Vulnerabilities

### 1. Investigation Association Race Condition

**Location**: `InvestigationService.createOrAssociateInvestigation()`  

**Scenario**:
1. User A: `@RunbookAI investigate X` in thread T
2. User B: `@RunbookAI investigate Y` in same thread T (before A completes)

**Flow**:
- Both trigger association check
- Both find no existing reusable investigation
- Both create new investigations
- Thread association may be overwritten

**Evidence**: Look at `InvestigationService.ts` lines 134-170 for the association query logic without any locking or transaction at the association decision point.

### 2. Channel Lookup Field Mismatch

**Location**: `backend/infrastructure/MongoInvestigationRepository.ts:68-71` vs `Investigation.model.ts:81`

```typescript
// MongoInvestigationRepository.ts - findBySlackChannel
async findBySlackChannel(channelId: string): Promise<Investigation | null> {
  return this.model.findOne({ "metadata.slackChannelId": channelId });  // WRONG FIELD
}

// Investigation.model.ts - Schema
InvestigationSchema.index({ "metadata.slackChannelId": 1 });  // Index exists but never used correctly
InvestigationSchema.index({ "metadata.teamId": 1, "metadata.channelId": 1 });  // Correct field but no method uses this
```

**Impact**: Channel-first association always fails to find existing investigations, potentially creating duplicates.

### 3. Investigation Update Race

**Location**: `InvestigationService` → `MongoInvestigationRepository.update()`

**Scenario**:
- Two concurrent requests update the same investigation metadata
- Last write wins, earlier changes lost
- No event versioning or conflict detection

**Contrast**: Incident domain handles this with OCC + retry; Investigation does not.

---

## Data Flow: Event to Persistence

### Investigation Created Flow

```
Slack Event → SlackHandlers → InvestigationService.createInvestigation()
    ↓
Investigation.aggregate root created (events collected)
    ↓
InvestigationRepository.create(investigation)
    ↓
InvestigationModel.save() → MongoDB
    ↓
InvestigationService.getTimeline() → TimelineService
    ↓
Timeline models created
    ↓
Domain events published via EventBus
```

### Event Bus Integration

**File**: `backend/infrastructure/InProcessEventBus.ts`

Events are published in-memory and handled by `TimelineHandler.ts` and `AuditEventHandler.ts`. No separate event store; events must be processed before app restart or they're lost.

---

## Idempotency Coverage Matrix

| Operation | Idempotency Source | Status |
|-----------|-------------------|--------|
| Slack delivery | `slackProcessedEvents` collection | ✅ |
| Declare incident | `idempotencyKey` + version field | ✅ |
| Declare investigation | None (only association check) | ❌ |
| Update incident | Version + retry | ✅ |
| Update investigation | None (last-write-wins) | ❌ |
| Resolve incident | Version + status check | ✅ |
| Resolve investigation | Version + status check | ❌ |
| Link incident to channel | `link:${targetId}:${channelId}:${triggerId}` key | ✅ |
| Add message to timeline | `addMessageRef()` duplicate check | ✅ |
| Role assignment | `acknowledgeRole()` idempotent check | ✅ |

---

## Recommendations

### 1. Add Version Field to Investigation Model

**Change**:
```typescript
// investigation.model.ts
version: { type: Number, default: 1 }
```

### 2. Implement OCC in MongoInvestigationRepository.update()

Mirror the pattern from `MongoIncidentRepository`:
```typescript
async update(investigation: Investigation): Promise<Investigation> {
  // Use findOneAndUpdate with version check
  const updated = await InvestigationModel.findOneAndUpdate(
    { _id: investigation.id, version: investigation.version },
    { $set: { ...doc, version: investigation.version + 1 } }
  );
  if (!updated) throw new InvestigationVersionConflictError();
  investigation.version++;
  return investigation;
}
```

### 3. Add Idempotency to Investigation Creation

Pass an `idempotencyKey` (e.g., `${teamId}:${channelId}:${threadTs}`) and use it in `createOrAssociate`:
```typescript
const existing = await repo.findByIdempotencyKey(teamId, key);
if (existing) return existing;
await idempotency.claim(teamId, key);
// Then create
```

### 4. Fix Channel Lookup Field Inconsistency

**Option A**: Rename `metadata.slackChannelId` → `metadata.channelId` everywhere and reindex.  
**Option B**: Add alias index and update all queries to use `metadata.slackChannelId`.  
**Option C**: Update `findBySlackChannel` to use correct field.

**Recommended**: Option C with migration plan.

### 5. Add Transaction for Association Race Protection

Wrap the association check + create in a MongoDB transaction if using a replica set, or add a unique compound index on `{ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1, status: 1 }` and catch duplicate key errors.

---

## Summary

| Issue | Severity | Impact |
|-------|----------|--------|
| No OCC for Investigation | High | Data loss on concurrent updates |
| Channel lookup field mismatch | High | Duplicate investigations in same channel |
| No create-time idempotency for Investigation | Medium | Duplicate investigations from same channel/thread |
| In-process EventBus | Medium | Events lost on restart; no event sourcing |
| TTL on processedEvents (14 days) | Low | Old deliveries may create new records |