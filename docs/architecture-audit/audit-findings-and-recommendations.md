# RunbookAI Architecture Audit: Findings and Recommendations

## Executive Summary

The RunbookAI repository implements a dual-domain model where the legacy `Incident` domain (coordination-focused) and the newer `Investigation` domain (AI-analysis focused) coexist. While both are functional, critical gaps exist in the Investigation domain's concurrency handling and Slack-channel association logic.

---

## Critical Findings

### Finding 1: Channel Lookup Uses Inconsistent Metadata Field
**Severity**: Critical  
**Location**: `backend/infrastructure/MongoInvestigationRepository.ts:68-71` vs `backend/models/Investigation.model.ts:81`  
**Evidence**:
- `findBySlackChannel()` queries `metadata.slackChannelId`
- Schema defines index on `metadata.slackChannelId` but association uses `metadata.channelId`
- `findReusableBySlackChannel()` correctly uses `metadata.channelId`

```typescript
// MongoInvestigationRepository.ts - BY CHANNEL (BROKEN)
async findBySlackChannel(channelId: string): Promise<Investigation | null> {
  return this.model.findOne({ "metadata.slackChannelId": channelId });  // WRONG
}

// Schema line 81
InvestigationSchema.index({ "metadata.slackChannelId": 1 });  // Unused

// Correct usage - BY THREAD
async findReusableBySlackThread(...) {
  return this.model.findOne({ "metadata.channelId": channelId, ...});  // CORRECT
}
```

**Impact**: Channel-first investigation association always fails, causing duplicate investigations in the same Slack channel.

---

### Finding 2: Investigation Domain Lacks Optimistic Concurrency Control
**Severity**: High  
**Location**: `backend/infrastructure/MongoInvestigationRepository.ts:96-103`  
**Evidence**:
- No `version` field in `Investigation` model
- `update()` uses `upsert: true` without version check
- No `IncidentVersionConflictError` equivalent
- `InvestigationService` has no retry logic for concurrent updates

```typescript
// InvestigationRepository.ts doesn't include version in update
async update(investigation: Investigation): Promise<Investigation> {
  await InvestigationModel.findByIdAndUpdate(investigation.id, { $set: toDocument(investigation) }, { upsert: true });
  return investigation;
}
```

**Comparison**: `Incident` domain properly implements OCC with version field and retry (see `MongoIncidentRepository.ts:163-184`).

**Impact**: Concurrent updates (e.g., multiple users modifying investigation metadata) can silently lose changes. The last write always wins.

---

### Finding 3: Investigation Creation Has No Idempotency Protection
**Severity**: High  
**Location**: `backend/services/MentionIntentDetector.ts` and `InvestigationService.createInvestigation()`  
**Evidence**:
- No `idempotencyKey` parameter in `createInvestigation()`
- Association check (`findReusableBySlackThread`) is not atomic
- No uniqueness constraint preventing duplicate investigations from same trigger

**Impact**: Slack event replay or concurrent triggers from the same thread can create duplicate investigations. This is mitigated but not prevented by the association fallback.

---

### Finding 4: Dual Domain Event Emission Risk
**Severity**: Medium  
**Location**: `Investigation` and `Incident` domains both emit timeline entries  
**Evidence**:
- `Investigation.ts:586-591` emits `InvestigationDomainEvent` with timeline updates
- `Incident.ts` emits `IncidentDomainEvent` with similar structure
- `Investigation.investigationId` links to `Incident` but both maintain separate timelines

**Impact**: If both domains operate on the same incident/investigation pair, duplicate timeline entries are possible. This needs coordination.

---

### Finding 5: AI vs Human Authority Boundary Unclear
**Severity**: Medium  
**Location**: `backend/services/QuestionAnsweringService.ts` vs `InvestigationService.ts`  
**Evidence**:
- Both services handle Slack events
- `QuestionAnsweringService`: read-only, never creates
- `InvestigationService`: creates, modifies state
- No explicit permission model or RBAC distinction in code

**Impact**: Hard to audit who (human vs AI) made changes. The `author` field in events may not distinguish actor types.

---

### Finding 6: Event Bus is In-Process Only (Not Durable)
**Severity**: Medium  
**Location**: `backend/infrastructure/InProcessEventBus.ts`  
**Evidence**:
- Events are published in-memory via `publishAll()`
- No persistence of events
- On restart, unprocessed events are lost

```typescript
export class InProcessEventBus implements IEventBus {
  private readonly _handlers: Array<(event: InvestigationDomainEvent) => void> = [];
  publish(event: InvestigationDomainEvent): void {
    this._handlers.forEach(h => h(event));
  }
}
```

**Impact**: If the process crashes between creating an investigation and processing its events, the timeline may be incomplete. This is eventually consistent (via recovery queries) but can cause temporary gaps.

---

## Positive Findings

### ✅ Strong Separation of Concerns
The trigger layer (`domains/trigger/`) cleanly isolates Slack event parsing from business logic. Adapters, factories, and validators are well-factored.

### ✅ Durable Job Queue for Slack Operations
`SlackGateway.ts` implements a robust durable job pattern with:
- Idempotency via unique keys
- Retry with exponential backoff
- Rate limit handling
- Crash recovery

### ✅ Audit Trail in Incident Domain
The `activity` array and `timeline` array provide complete history in the Incident domain. Every mutation emits events.

### ✅ State Machine Enforcement
Both `IncidentStatus` and `InvestigationStatus` use strict transition matrices that throw on invalid state changes.

### ✅ Test Coverage
`InvestigationAssociation.test.ts` validates the core association logic. Tests cover duplicate prevention and matching order.

---

## Recommendations (Prioritized)

### P0 - Critical (Must Fix Before Production Scale)

1. **Fix Channel Lookup Field Inconsistency**
   - Update `MongoInvestigationRepository.findBySlackChannel()` to use `metadata.channelId`
   - Add migration script to rename `slackChannelId` → `channelId` in existing documents
   - Remove the unused `metadata.slackChannelId` index

2. **Add Optimistic Concurrency to Investigation Domain**
   - Add `version` field to `Investigation` model
   - Implement OCC in `MongoInvestigationRepository.update()`
   - Add retry logic in `InvestigationService` for version conflicts
   - Document as breaking change (API contract update needed)

### P1 - High (Should Fix Soon)

3. **Add Idempotency to Investigation Creation**
   - Add optional `idempotencyKey` parameter to `InvestigationService.createInvestigation()`
   - Use structured key: `investigation:${teamId}:${channelId}:${threadTs}`
   - Check existing before create

4. **Fix Field Naming for Clarity**
   - Rename `metadata.slackChannelId` → `metadata.channelId` across all code
   - Ensure all three lookup methods use consistent field names:
     - `findBySlackChannel`
     - `findReusableBySlackChannel`
     - `findReusableBySlackThread`

### P2 - Medium (Improve Reliability)

5. **Add Database Transactions for Association**
   - Use MongoDB transactions (if replica set) for association check + create
   - Or add unique compound index and handle duplicate key errors

6. **Make Event Bus Durable (Optional)**
   - Consider using MongoDB capped collection or separate events collection
   - Ensure events survive process restart
   - Currently acceptable for MVP; plan for v2

### P3 - Low (Nice to Have)

7. **Separate Event Emission Between Domains**
   - Ensure Investigation events don't duplicate Incident timeline
   - Add coordination flag or use Investigation events only

8. **Define AI vs Human Permission Model**
   - Add `isAI: boolean` to events
   - Or use separate event types for AI-initiated actions

---

## Architecture Gaps Summary

| Gap | Location | Impact |
|-----|----------|--------|
| Channel lookup bug | `MongoInvestigationRepository.findBySlackChannel` | Duplicate investigations |
| No OCC for Investigation | `Investigation` model & repository | Data loss on concurrent updates |
| No create-time idempotency | `InvestigationService` | Duplicate investigations |
| In-process EventBus | `InProcessEventBus` | Events lost on restart |
| Field naming inconsistency | `Investigation.model.ts`, `MongoInvestigationRepository.ts` | Confusing, bugs |

---

## Decision Record

### D1: Keep Dual Domain Model (Incident + Investigation)

**Context**: Both `Incident` and `Investigation` aggregate roots exist in the codebase.

**Decision**: **Do not merge** them. They serve distinct purposes:
- **Incident**: Human-coordinated workflow (slash commands, roles, actions, follow-ups)
- **Investigation**: AI-driven analysis with findings, runbooks, evidence

**Rationale**: 
- Merging would conflate coordination and analysis concerns
- Incident already has mature features (roles, updates, escalation)
- Investigation is the future, Incident is the present

**Next Step**: Implement bidirectional sync between `Incident.investigationId` and `Investigation.metadata`.

---

## Questions for Stakeholders

1. **Channel Lookup**: Should `findBySlackChannel` support searching across all threads in a channel, or only the most recent? The current implementation returns all - is this the intended behavior?

2. **Association Race Condition**: Should we implement application-level locking for association, or rely on database constraints + error handling?

3. **EventBus Durability**: Is event loss on restart acceptable, or should we invest in durable event storage?

4. **AI Authority**: Should AI be allowed to resolve investigations, or should only humans be able to do so?

---

## Document Changelog

| Version | Date | Changes |
|---------|------|---------|
| 1.0 | 2026-12-02 | Initial audit - 6 findings identified, 8 recommendations |

---

## Related Files

### Domain Models
- `backend/domains/investigation/Investigation.ts` - Aggregate root
- `backend/domains/incident/Incident.ts` - Legacy aggregate root
- `backend/domains/investigation/InvestigationStatus.ts` - State enum

### Repositories
- `backend/infrastructure/MongoInvestigationRepository.ts`
- `backend/infrastructure/MongoIncidentRepository.ts`

### Handlers
- `backend/handlers/SlackHandlers.ts`
- `backend/slack/IncidentSlackHandlers.ts`

### Models
- `backend/models/Investigation.model.ts`
- `backend/models/Incident.model.ts`
- `backend/models/IncidentOps.model.ts`

### Services
- `backend/services/InvestigationService.ts`
- `backend/services/QuestionAnsweringService.ts`
- `backend/services/MentionIntentDetector.ts`