# RunbookAI Architecture Audit: Domain - Investigation

## Overview

The `Investigation` domain is the core aggregate of the new RunbookAI architecture. It is designed following Domain-Driven Design (DDD) principles, focusing on state encapsulation and event collection.

## Aggregate Root: Investigation

Located at `backend/domains/investigation/Investigation.ts`.

### State and Identity
- **Identity**: Uses a UUID (`InvestigationId`).
- **Encapsulation**: Properties are private or protected, with mutations happening through explicit domain methods.
- **Events**: Collects `InvestigationDomainEvent` instances for asynchronous processing.

### Key Components
- **Trigger**: Every investigation starts from a `Trigger` (Slack, GitHub, etc.), which is stored as part of the aggregate.
- **Evidence**: A collection of `EvidenceId`s representing source data (Slack messages, PRs).
- **Findings**: A collection of `FindingId`s representing AI-generated insights.
- **Runbook**: Linked to a `RunbookId` generated after resolution.

---

## Investigation Lifecycle

Defined in `backend/domains/investigation/InvestigationStatus.ts`.

| State | Type | Description |
|-------|------|-------------|
| **Draft** | Initial | The investigation is created but not yet active. |
| **CollectingEvidence** | Active | The system is gathering data from Slack/GitHub. |
| **Analyzing** | Active | AI is processing the collected evidence. |
| **GeneratingFindings** | Active | AI is producing actionable insights. |
| **Resolved** | Terminal (Domain) | Human operator has marked the issue fixed. |
| **GeneratingRunbook** | Post-Resolve | System is creating the final runbook. |
| **WaitingApproval** | Post-Resolve | Runbook is pending human review. |
| **Completed** | Final | Investigation and documentation are complete. |
| **Archived** | Terminal | Investigation is closed and archived. |

### Transitions
- Transitions are strictly enforced via `canTransition()` logic.
- **Reopening**: A `Resolved` investigation can be reopened to `CollectingEvidence`.
- **Human vs AI**: `Resolved` is explicitly a human action. AI drives the intermediate analysis states.

---

## Service Layer: InvestigationService

Located at `backend/domains/investigation/InvestigationService.ts`.

### Responsibilities
1. **Orchestration**: Manages the interaction between the domain, repository, and event bus.
2. **Association Logic**: Implements the `createOrAssociateInvestigation` strategy for Slack conversations.
3. **Timeline Management**: Coordinates with `TimelineService` to record events.
4. **Idempotency**: Ensures that duplicate triggers don't create duplicate investigations.

---

## Domain Comparison: Incident vs Investigation

| Feature | Incident (Legacy) | Investigation (Current) |
|---------|-------------------|-------------------------|
| **Identity** | Slack Channel ID based | Internal UUID based |
| **States** | Detected → Closed (8 states) | Draft → Archived (9 states) |
| **AI Focus** | Low (Coordination) | High (Analysis/Findings) |
| **Persistence** | Mongo + Versioning | Mongo + Repository Pattern |
| **Events** | `IncidentDomainEvent` | `InvestigationDomainEvent` |

### The "Bridge"
The legacy `Incident` aggregate has an `investigationId` field, allowing a 1:1 mapping between a coordination-focused incident and an analysis-focused investigation.

---

## Findings

1. **State Overlap**: Both domains have `Resolved` states, but they are driven by different actions (Slack `/inc resolve` vs AI interaction).
2. **Event Duplication**: Many events (e.g., status changes) are emitted by both domains, potentially leading to double-logging in audit trails if not handled.
3. **Aggregate Complexity**: The `Investigation` aggregate is becoming a "God Object" for all analysis data. Consideration should be given to splitting Evidence and Findings into their own sub-aggregates if they grow.
