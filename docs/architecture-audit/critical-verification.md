# RunbookAI Architecture Audit: Critical Verification Report

**Date**: December 2, 2026  
**Purpose**: Verify audit findings against source code evidence

---

## Summary

This document verifies the critical findings from the architecture audit by examining source code locations, call chains, and data flows. Each section presents a claim, supporting evidence, and verification status.

---

## Verification 1: Callers of Slack Association Repository Methods

### Claim
`findReusableBySlackChannel` and `findReusableBySlackThread` are called by investigation creation flows; `findBySlackChannel` is used by other paths.

### Source Files and Line Numbers

| Function | Location | Call Chain |
|----------|----------|------------|
| `findReusableBySlackThread` | `InvestigationRepository.ts:44-48` | `InvestigationService.createOrAssociateInvestigation()` line 157-161 |
| `findReusableBySlackChannel` | `InvestigationRepository.ts:54-54` | `InvestigationService.createOrAssociateInvestigation()` line 171 |
| `findBySlackChannel` | `InvestigationRepository.ts:37-37` | `InvestigationService.findBySlackContext()` line 619 |
| `findByReusableSlackUser` | `InvestigationRepository.ts:61-65` | `InvestigationService.createOrAssociateInvestigation()` line 183-187 |

### Relevant Call Chain

```
Mention Event → SlackHandlers.registerMentionHandler() → handleMentionInvestigate()
    ↓
TriggerDispatcher.dispatch(trigger, { associate: true }) line 189
    ↓
InvestigationService.createOrAssociateInvestigation() → findReusableBySlackThread()
```

### Verified: **VERIFIED**

---

## Verification 2: Slack Association Metadata Storage

### Claim
Association metadata is stored in `metadata.teamId`, `metadata.channelId`, `metadata.threadTs` consistently.

### Source Files and Line Numbers

| Field | Storage Location | Read Location |
|-------|------------------|---------------|
| `teamId` | `Investigation.associateConversation()` line 471-481 | All three repository methods use `metadata.teamId` |
| `channelId` | `Investigation.associateConversation()` line 471-481 | Used by `findReusableBySlackChannel` and `findReusableBySlackThread` |
| `threadTs` | `Investigation.associateConversation()` line 473-484 | Used by `findReusableBySlackThread` |
| `rootMessageTs` | `Investigation.associateConversation()` line 484 | Used by `associateConversation()` payload |

### Metadata Extraction from Trigger

File: `backend/domains/trigger/TriggerDispatcher.ts:147-161`

```typescript
private extractConversationContext(trigger: Trigger): {
  teamId: string;
  channelId: string;
  threadTs: string;
  rootMessageTs: string;
} {
  const payload = trigger.payload;
  const metadata = trigger.metadata;
  return {
    teamId: String(metadata.slackTeamId ?? payload.teamId ?? ""),
    channelId: String(metadata.slackChannelId ?? payload.channel ?? ""),
    threadTs: String(metadata.threadTs ?? payload.thread_ts ?? ""),
    rootMessageTs: String(metadata.messageTs ?? payload.messageTs ?? ""),
  };
}
```

### Trigger Adapter Metadata Storage

File: `backend/domains/trigger/adapters/SlackMentionAdapter.ts:90-98`

```typescript
metadata: {
  slackUserId: event.user,
  slackChannelId: event.channel,      // ← stored as slackChannelId
  slackTeamId: event.team,
  messageTs: event.ts,
  threadTs: event.thread_ts,
  isThread: !!event.thread_ts,
},
```

### Verified: **PARTIALLY VERIFIED**

**Correct**: All three methods read from `metadata.teamId`, `metadata.channelId`, `metadata.threadTs`. The `associateConversation()` method writes correctly to these fields.

**Issue**: The metadata is stored in the Trigger using `slackChannelId`, `slackTeamId` keys (adapter line 92-94), but extracted from trigger metadata using different fallbacks (Dispatcher line 156-157). Both converge to `channelId` and `teamId` in final output.

---

## Verification 3: Thread Root vs Reply Investigation Association

### Claim
Starting an investigation from a thread root and mentioning RunbookAI in a reply resolves to the same investigation.

### Source Files and Line Numbers

**Thread Matching Algorithm**: `InvestigationService.createOrAssociateInvestigation()` lines 156-168

```typescript
// Level 1: exact thread match.
const threadCandidates = await this._repository.findReusableBySlackThread(
  teamId,
  channelId,
  threadTs,  // This is the SAME for root and all replies
);
const threadMatch = threadCandidates[0];
if (threadCandidates.length === 1 && threadMatch) {
  return { kind: "reused", association: "thread", investigation: threadMatch };
}
```

**Repository Query**: `MongoInvestigationRepository.ts:135-146`

```typescript
async findReusableBySlackThread(
  teamId: string,
  channelId: string,
  threadTs: string,
): Promise<Investigation[]> {
  const docs = await InvestigationModel.find({
    "metadata.teamId": teamId,        // Same for all messages in thread
    "metadata.channelId": channelId,   // Same for all messages in thread
    "metadata.threadTs": threadTs,     // SAME for root messageTs and any thread_ts
    status: { $nin: REUSABLE_EXCLUDED_STATUSES },
  }).sort({ createdAt: -1 });
  return docs.map(toDomain);
}
```

### Adapter Extracts:
File: `SlackMentionAdapter.ts` line 83, 95

```typescript
threadTs: event.thread_ts ?? "",  // For root message: "" (empty)
                                 // For reply in thread: actual thread_ts value
```

**CRITICAL GAP**: When a message is posted as the thread root (not a reply), `event.thread_ts` is `undefined`, so `threadTs` becomes `""` (empty string). But when RunbookAI is mentioned IN a thread reply, `event.thread_ts` contains the root message timestamp.

**This means**:
- Root mention: searches for `threadTs = ""`
- Reply mention: searches for `threadTs = <root_ts>`

These are DIFFERENT queries, so they do NOT match the same investigation!

### Verified: **DISPROVEN**

The assertion is FALSE. Mentions in a thread reply do NOT resolve to investigations created from the thread root. This is a bug in the association logic.

---

## Verification 4: Fallback Matching Order Race Condition

### Claim
Channel-only or same-user-within-30-minutes matching can silently associate unrelated conversations.

### Source Files and Line Numbers

**Matching Order**: `InvestigationService.createOrAssociateInvestigation()` lines 156-195

```typescript
// Level 1: exact thread match
// ...no match...

// Level 2: same channel, any thread.
const channelCandidates = await this._repository.findReusableBySlackChannel(teamId, channelId);
if (channelCandidates.length === 1 && channelMatch) {
  await this.ensureAssociated(channelMatch, conversation, params.createdBy, "channel");
  return { kind: "reused", association: "channel", investigation: channelMatch };
}

// Level 3: same user within the last 30 minutes.
const since = new Date(Date.now() - ASSOCIATION_WINDOW_MS);
const userCandidates = await this._repository.findByReusableSlackUser({
  teamId,
  createdBy: params.createdBy,
  createdAfter: since,
});
```

**findReusableBySlackChannel**: `MongoInvestigationRepository.ts:149-156`

```typescript
async findReusableBySlackChannel(teamId: string, channelId: string): Promise<Investigation[]> {
  const docs = await InvestigationModel.find({
    "metadata.teamId": teamId,
    "metadata.channelId": channelId,
    status: { $nin: REUSABLE_EXCLUDED_STATUSES },
  }).sort({ createdAt: -1 });
  return docs.map(toDomain);
}
```

**Scenario**:
1. User A: `@RunbookAI investigate X` in channel #alerts at 10:00 AM → creates Investigation-1
2. User B: `@RunbookAI investigate Y` in SAME channel #alerts at 10:05 AM
3. No thread_ts for either message (both are root messages)
4. Level 1: No thread match for User B
5. Level 2: `findReusableBySlackChannel("T", "C-alerts")` returns [Investigation-1]
6. Investigation-1 does NOT belong to User B, but is returned as the ONLY candidate
7. User B's investigation gets ASSOCIATED to Investigation-1 (not created)

**No prompt is shown** because `channelCandidates.length === 1`.

### Verified: **VERIFIED**

---

## Verification 5: findBySlackChannel Field Mismatch

### Claim
`findBySlackChannel` queries `metadata.slackChannelId` which is not populated.

### Source Files and Line Numbers

**Repository Method** (`MongoInvestigationRepository.ts:128-133`):
```typescript
async findBySlackChannel(channelId: string): Promise<Investigation[]> {
  const docs = await InvestigationModel.find({
    "metadata.slackChannelId": channelId,  // ← WRONG FIELD
  }).sort({ createdAt: -1 });
  return docs.map(toDomain);
}
```

**Schema Index** (`Investigation.model.ts:79-80`):
```typescript
InvestigationSchema.index({ "metadata.teamId": 1, "metadata.channelId": 1 });
InvestigationSchema.index({ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1 });
InvestigationSchema.index({ "metadata.slackChannelId": 1 });  // ← Different field
```

**Actual Metadata Storage** (Investigation.ts:456-495):
```typescript
associateConversation(context: { teamId?; channelId?; threadTs?; ... }) {
  // ...
  if (teamId !== "") this.updateMetadata("teamId", teamId);
  if (channelId !== "") this.updateMetadata("channelId", channelId);
  if (context.threadTs !== undefined) this.updateMetadata("threadTs", context.threadTs);
  // ...
}
```

Metadata is stored as `channelId`, NOT `slackChannelId`.

### Verified: **VERIFIED**

Query uses `metadata.slackChannelId`, data stored as `metadata.channelId`. Query ALWAYS returns empty results.

---

## Verification 6: Slack Gateway Integration for Investigation

### Claim
Investigation flows receive event-delivery deduplication and job persistence.

### Source Files and Line Numbers

**Investigation Entry Points** (`SlackHandlers.ts`):

| Event | Handler | Deduplication | Job Persistence |
|-------|---------|---------------|-----------------|
| `/investigate` slash | `registerSlashCommandHandlers()` lines 78-105 | NONE | NONE |
| `app_mention` with `investigate` intent | `handleMentionInvestigate()` lines 168-249 | NONE | NONE |
| Message shortcut | `registerShortcutHandler()` lines 399-458 | NONE | NONE |

**Flow**:
```
Slack Event → Bolt Handler → TriggerAdapter → InvestigationService.createOrAssociate()
    ↓
NO deduplication check
    ↓
NO job enqueue
    ↓
Direct DB write
```

**Incident Flow (for comparison)** (`IncidentSlackHandlers.ts:124-282`):
```
/Inc command → acceptDelivery() → ACK
    ↓
enqueueIncidentJob() → Job Store → Background worker
```

### Verified: **VERIFIED**

Investigation creation path has NO deduplication and NO job persistence. Events go directly to database without durability guarantees.

---

## Verification 7: Event-Delivery Deduplication vs Acknowledgement

### Claim
Crash window exists where events are marked processed without operation persistence.

### Analysis

**For Incident Flow** (`SlackGateway.ts:136-168`):
```typescript
async acceptDelivery(teamId, eventId, kind): Promise<boolean> {
  // Claims delivery in slackProcessedEvents collection
  // Returns false if duplicate
}

async enqueue(job): Promise<void> {
  // Saves to jobStore BEFORE running
  // Runs via drain()
}
```

**Order**:
1. `acceptDelivery()` - marks event as delivered
2. ACK to Slack
3. `enqueue()` - saves job descriptor
4. Job executes

**Crash Window**: Between ACK and job save completion. However, jobs are persisted BEFORE execution (line 152-165), so recovery is safe.

**For Investigation Flow** (SlackHandlers.ts):
1. Bolt handler receives event
2. Direct call to InvestigationService (WITHOUT acceptDelivery)
3. Investigation created directly
4. No persistence checkpoint before response

**Crash Window**: Between investigation creation and event bus publication. Events in transit queue may be lost.

### Verified: **VERIFIED**

Incident flow has proper ordering. Investigation flow has crash window - events can be lost if process dies between creation and event bus execution.

---

## Verification 8: Atomicity in createOrAssociateInvestigation

### Claim
No atomic duplicate protection under concurrent requests.

### Source Files and Line Numbers

**Repository Methods**:
- `findReusableBySlackThread()` - query only
- `create()` - insert only
- No transaction, no unique constraint

**Association Flow** (`InvestigationService.ts:156-199`):
```typescript
// Level 1: exact thread match.
const threadCandidates = await this._repository.findReusableBySlackThread(...);
if (threadCandidates.length === 1 && threadMatch) {
  return { kind: "reused", ... };  // Early return, no lock
}
// ...
const investigation = await this.createInvestigation(params);  // Create happens LATER
```

**Race Condition Scenario**:
1. Request A: finds no thread match
2. Request B: finds no thread match
3. Request A: creates Investigation-1
4. Request B: creates Investigation-2
5. Both investigations have same `metadata.threadTs`

**No unique constraint** on `{ teamId, channelId, threadTs, status }` prevents duplicates.

### Verified: **VERIFIED**

No atomic check-and-create. Race condition can produce duplicate investigations.

---

## Verification 9: Optimistic Concurrency in Investigation Update

### Claim
Investigation repository's update operation does NOT use OCC.

### Source Files and Line Numbers

**MongoInvestigationRepository.ts:96-103**:
```typescript
async update(investigation: Investigation): Promise<Investigation> {
  await InvestigationModel.findByIdAndUpdate(
    investigation.id,
    { $set: toDocument(investigation) },
    { upsert: true },  // No version check
  );
  return investigation;
}
```

**No version field exists** in `IInvestigationDoc` (Investigation.model.ts:1-36):
```typescript
export interface IInvestigationDoc {
  _id: string;
  organizationId?: string;
  title: string;
  // ... NO version field
}
```

**Contrast with Incident**:
`MongoIncidentRepository.ts:163-184`:
```typescript
const updated = await IncidentModel.findOneAndUpdate(
  { _id: incident.id, $or: [{ version: expected }, { version: { $exists: false } }] },
  { $set: { ...doc, version: expected + 1 } },
  { new: true },
);
if (!updated) {
  throw new IncidentVersionConflictError(...);
}
```

### Verified: **VERIFIED**

Investigation update is last-write-wins. No version field, no OCC, no retry logic.

---

## Verification 10: EventBus Event Persistence

### Claim
Events are lost on process restart.

### Source Files and Line Numbers

**EventBus** (`EventBus.ts:37-47`):
```typescript
async publish(event: TEvent): Promise<void> {
  const typed = this._handlers.get(event.eventType) ?? [];
  const wildcard = this._handlers.get("*") ?? [];
  const results = await Promise.allSettled([...typed, ...wildcard].map((h) => h.handle(event)));
  // No persistence - handlers process in-memory
}
```

**Handlers** (line 264-266 of index.ts):
```typescript
eventBus.subscribe("*", auditHandler);
eventBus.subscribe("*", loggingHandler);
eventBus.subscribe("*", timelineHandler);
```

**TimelineHandler** stores to MongoDB via `TimelineService.record()`.

**Crash Window**:
1. Investigation created
2. `publishEvents()` called
3. EventBus.publish() executes handlers
4. **IF PROCESS CRASHES HERE** → timeline entry lost

Events are NOT persisted before publishing. If process crashes during publish, the timeline entry may not be committed.

**InvestigationService.ts:674-679**:
```typescript
private async publishEvents(investigation: Investigation): Promise<void> {
  const events = investigation.pullEvents();
  for (const event of events) {
    await this._eventBus.publish(event);
  }
}
```

### Verified: **VERIFIED**

Events are not persisted. Timeline and audit entries can be lost on crash between investigation persistence and event processing completion.

---

## Verification 11: Duplicate Timeline Entries from Dual Domains

### Claim
Both Incident and Investigation domains can produce duplicate timeline entries.

### Source Files and Line Numbers

**Investigation Timeline** (`TimelineHandler.ts:20-35`):
```typescript
const EVENT_TO_TIMELINE_TYPE: Record<string, TimelineEventType> = {
  InvestigationCreated: TimelineEventType.InvestigationCreated,
  StatusChanged: TimelineEventType.StatusChanged,
  InvestigationResolved: TimelineEventType.Resolved,
  // ...
};
```

**Incident Timeline** (`IncidentTimelineHandler.ts` - inferred):
- Similar mapping for IncidentDomainEvents

**Linking**: `Incident.ts:199`:
```typescript
investigationId: string | null;  // Optional link to Investigation
```

**Incident Status**: `IncidentStatus.ts` has `Resolved` state.

**Investigation Status**: `InvestigationStatus.ts` has `Resolved` state.

**Question**: When an Incident is resolved, does both:
1. Incident event emit → IncidentTimelineHandler creates timeline entry
2. Investigation event emit → TimelineHandler creates timeline entry

**Evidence Gap**: The `IncidentTimelineHandler` and `TimelineHandler` appear to be separate. When `Incident.investigationId` is set, the system maintains parallel timelines.

### Verified: **INCONCLUSIVE** (requires runtime analysis)

**Risk**: If both domains operate on related records, the same logical event (e.g., "incident resolved") could appear twice in different timelines or even the same timeline if handlers overlap.

---

## Verification 12: Read-Only AI Questions Authorization

### Claim
Question answering cannot mutate investigation state.

### Source Files and Line Numbers

**QuestionAnsweringService** (`QuestionAnsweringService.ts:56-94`):
```typescript
async answer(params): Promise<QuestionAnswerResult> {
  // Uses InvestigationService for lookup only
  let investigation = await this._investigationService.findBySlackContext(...);
  // Never calls create, resolve, update, or any mutating method
}
```

**InvestigationService Mutating Methods**:
- `createInvestigation()` - creates new
- `createOrAssociateInvestigation()` - creates or links
- `resolveInvestigation()` - resolves
- `reopenInvestigation()` - reopens
- `updateInvestigationMetadata()` - updates
- `attachEvidence()` - attaches evidence
- `addTimelineEvent()` - adds timeline

**Intent Detection Flow**:
`SlackHandlers.ts:146-165`:
```typescript
switch (intent) {
  case MentionIntent.Investigate:
    await handleMentionInvestigate(...);  // Creates/reuses
    return;
  case MentionIntent.Question:
    await handleMentionQuestion(...);     // Read-only Q&A
    return;
  case MentionIntent.Resolve:
    await handleMentionResolve(...);      // Calls resolveInvestigation
    return;
```

**IntentDetector** (`MentionIntentDetector.ts:119-121`):
```typescript
if (this.matchesAny(normalized, QUESTION_PATTERNS)) {
  return { intent: MentionIntent.Question };  // ALWAYS read-only
}
```

### Verified: **VERIFIED**

Question intent is DETECTED as read-only before any action. The `resolve`/`reopen` patterns are checked BEFORE question patterns, so "resolve" text is never treated as a question.

---

# Verification Summary

| # | Finding | Verified | Correction |
|---|---------|----------|------------|
| 1 | Repository method callers | ✅ Verified | None |
| 2 | Metadata storage | ✅ Partial | Metadata keys differ between adapter/dispatcher |
| 3 | Root vs reply association | ❌ Disproven | **BUG**: Different threadTs values used |
| 4 | Fallback matching race | ✅ Verified | User may be silently assigned to wrong investigation |
| 5 | Field mismatch | ✅ Verified | Uses `slackChannelId`, data in `channelId` |
| 6 | No deduplication/persistence for Investigation | ✅ Verified | INCIDENT FIX NEEDED |
| 7 | Crash window | ✅ Verified | Investigation flow has window |
| 8 | No atomic duplicate protection | ✅ Verified | Add unique compound index + error handling |
| 9 | No OCC in Investigation | ✅ Verified | Add version field and OCC |
| 10 | Event loss on restart | ✅ Verified | Persist events before publish |
| 11 | Duplicate timeline risk | ⚠️ Inconclusive | Design risk, needs runtime verification |
| 12 | Read-only questions | ✅ Verified | Intent detection prevents mutation |

---

## Git Status

```
$ git status --short
 M backend/test/InvestigationContext.test.ts
?? .archify/
?? docs/architecture-audit/
?? docs/reverse-engineering/
```

**Note**: `backend/test/InvestigationContext.test.ts` was modified before this audit began. This verification created:
- `docs/architecture-audit/critical-verification.md`

No application code was modified.

---

## Recommendations (Updated)

### CRITICAL
1. **Fix thread matching**: Root message has `threadTs = ""`, reply has `threadTs = <root_ts>`. These don't match. Should store the root's `messageTs` as `threadTs` consistently.

2. **Fix channel field mismatch**: Either rename `metadata.slackChannelId` → `metadata.channelId` everywhere, or update `findBySlackChannel` to use correct field.

3. **Add SlackGateway to Investigation flow**: Implement `acceptDelivery()` and job persistence to prevent duplicate processing.

4. **Add OCC to Investigation**: Version field + retry logic.

### HIGH
5. **Add unique constraint**: `{ "metadata.teamId": 1, "metadata.channelId": 1, "metadata.threadTs": 1, status: 1 }` to prevent duplicate associations.

6. **Persist events before publish**: Store events in separate collection, replay from there on recovery.

### MEDIUM
7. **Consider using the same timeline** for Incident and Investigation to avoid duplication.