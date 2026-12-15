# Rootly Slack-Based Incident Management: Corrected Reverse Engineering Report

*This document corrects unsupported claims from the original report, distinguishing documented behavior from observed behavior, and identifies areas requiring verification.*

---

## 1. Feature Workflow Diagram

**CORRECTED**: The original diagram contained several unverified and potentially incorrect claims.

```
SLACK USER → Rootly System
─────── ───────────────
│  
│ /rootly new (or equivalent command)
│────────────────────────────────────────►
│ [Slash Command Handler]
│  
▼  
┌──────────────────────────────────────────────────────────────────────────────┐
│ Slack Modal Form │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ Title (required) │                                                  │ │
│ │ Summary (optional) │                                                 │ │
│ │ Severity: Dropdown │                                                 │ │
│ │ Type: Cloud/Security/Customer-Facing/Default │                     │ │
│ │ Mark as Private [checkbox] │                                          │ │
│ │ Organization (multi-org workspaces only) │                           │ │
│ └────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
│  
│ Create
│────────────────────────────────────────  
│ [API: POST /v1/incidents via Bolt view_submission webhook]  
▼  
┌──────────────────────────────────────────────────────────────────────────────┐
│ Incident Record Created │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ id: UUID (RFC 4122 format) │                                          │ │
│ │ sequential_id: 12345 (for "INC-12345" display) │                       │ │
│ │ title, summary, severity, type │                                        │ │
│ │ status: "detected" | "investigating" | "identified" | ... │            │ │
│ │ private: boolean │                                                        │ │
│ │ slack_channel_id: "Cxxxxx" (nullable) │                               │ │
│ │ slack_channel_name: "incident-12345-payment-issues" │               │ │
│ └────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
│  
▼  
┌──────────────────────────────────────────────────────────────────────────────┐
│ Slack Channel Management │
│ • Create dedicated incident channel (configurable via Smart Defaults) │    │
│ • Post initial system message with control buttons │                    │
│ • Invite Rootly AI bot to channel │                                       │
│ • Add control-message bookmark │                                          │
│ NOTE: Channel creation may be configurable, not mandatory for all setups │ │
└──────────────────────────────────────────────────────────────────────────────┘
│  
▼  
┌──────────────────────────────────────────────────────────────────────────────┐
│ Timeline & Workflow Activation │
│ • Record: "INCIDENT_DECLARED" in timeline │                              │
│ • Execute incident workflows (assign roles, notify stakeholders) │        │
│ • AI Assistant ("RootlyAI") may monitor channel for catch-up summaries │    │
│ • Status page updates can be auto-drafted │                              │
│ NOTE: @Rootly AI Agent ≠ Rootly Meeting Scribe (distinct capabilities) │   │
└──────────────────────────────────────────────────────────────────────────────┘
│  
▼  
│ @Rootly can now be mentioned in the channel for AI assistance
▼  
┌────────────────────────────────────────────────────────┐
│ ONGOING INCIDENT RESPONSE (in-channel) │
│ │
│ • /rootly status → Check current incident │
│ • /rootly resolve → Mark resolved, trigger retro │
│ • /rootly update → Change severity/type │
│ • /rootly timeline → Add events from messages │
│ • @Rootly ask questions with context │
│ │
│ Messages → Timeline (via AI Assistant or manual emoji reactions) │
└────────────────────────────────────────────────────────┘
```

---

## 2. Step-by-Step Interaction Sequence

### Phase 1: Incident Creation

| Step | Action | Evidence |
|------|--------|----------|
| 1 | User types `/rootly new` (or `/rootly`, `/inc`) in Slack channel | Slash commands require `commands` scope (DOCUMENTED) |
| 2 | Rootly opens modal form | Modal opened via Bolt `views.open` (DOCUMENTED) |
| 3 | User fills form | Form contains: title (required), summary, severity, type (DOCUMENTED) |
| 4 | User clicks "Create" | Modal submits via `view_submission` interaction (DOCUMENTED) |
| 5 | Rootly calls `POST /v1/incidents` | JSON:API format payload (DOCUMENTED) |
| 6 | Incident record created | Returns UUID, sequential_id (for INC-XXXXX format), slack_channel_id (DOCUMENTED) |
| 7 | Channel auto-created | Via Smart Defaults or workflows: Cxxxxx channel (DOCUMENTED, but configurable) |
| 8 | Initial message posted | System message with incident details, control buttons (OBSERVED in RunbookAI pattern) |

### Phase 2: Slack Conversation Association

| Step | Action | Evidence |
|------|--------|----------|
| 1 | Rootly stores slack_channel_id in incident record | API response includes channel association (DOCUMENTED) |
| 2 | Rootly AI bot invited | Bot becomes member of new incident channel (DOCUMENTED) |
| 3 | Control message posted | Contains buttons for incident actions (OBSERVED pattern) |
| 4 | Messages monitored | AI Assistant ("RootlyAI") listens for conversation context (INFERRED) |

**NOTE**: The distinction between "@Rootly AI Agent" and "Rootly Meeting Scribe" is not clearly documented. These may be separate features with different capabilities.

### Phase 3: Duplicate Detection

| Mechanism | Description | Evidence |
|-----------|-------------|----------|
| Alert dedup | At alert ingestion via monitoring tools; keyed deduplication via stable IDs | DOCUMENTED |
| Incident search | Manual search via `/rootly investigate` | INFERRED - exact behavior unverified |
| Manual linking | `/rootly link INC-12345` or message action | DOCUMENTED - command exists |

**IMPORTANT**: Alert deduplication applies to external alert sources, NOT to Slack message duplication. These are separate systems.

### Phase 4: Message → Timeline Entry

| Method | Description | Evidence |
|--------|-------------|----------|
| Emoji reaction 📌 or 💾 | React to any message in incident channel | DOCUMENTED |
| Slash command `/rootly timeline` | Via modal (requires confirmation flow) | DOCUMENTED |
| AI Scribe summaries | "Here's what you missed" for late joiners | INFERRED - behavior unverified |
| API `POST /v1/incident_events` | Programmatic timeline entries | DOCUMENTED |

### Phase 5: Lifecycle & Identity

| Status Transition | Command/API | Evidence |
|-------------------|-------------|----------|
| Triage → Started | `/rootly status` or button click | INFERRED - exact names need verification |
| Started → Mitigated | `/rootly mitigate` | INFERRED - exact command unverified |
| Mitigated → Resolved | `/rootly resolve` | DOCUMENTED |
| Resolved → Closed | Manual or workflow | DOCUMENTED |
| Cancelled | `/rootly cancel` | INFERRED - can only cancel during Triage in Rootly |

---

## 3. UI Routes and API Endpoint Candidates

**IMPORTANT**: The following routes are documented API endpoints but their exact UI usage may vary.

### Documented API Endpoints

| Method | Endpoint | Purpose | Evidence |
|--------|----------|---------|----------|
| POST | `/v1/incidents` | Create new incident | DOCUMENTED |
| GET | `/v1/incidents` | List incidents (paginated, filterable) | DOCUMENTED |
| PATCH | `/v1/incidents/{id}` | Update incident | DOCUMENTED |
| GET | `/v1/incidents/{id}` | Get incident detail | DOCUMENTED |
| POST | `/v1/ai/chat` | AI chat with incident context | DOCUMENTED |
| GET | `/v1/slack_channels` | List synced Slack channels | DOCUMENTED |
| GET | `/v1/slack_users` | List Slack users for @mentions | DOCUMENTED |
| POST | `/v1/incident_events` | Timeline events | DOCUMENTED |

### UI Routes (Unverified Candidates)

The following routes were listed in the original report but are **UNVERIFIED** and should not be assumed:

| Route | Purpose | Verification Status |
|-------|---------|---------------------|
| `/incidents` | Incident dashboard | UNVERIFIED |
| `/incidents/{id}` | Incident detail page | UNVERIFIED |
| `/incidents/new` | Create incident form | UNVERIFIED |
| `/incidents/{id}/timeline` | Incident timeline | UNVERIFIED |
| `/incidents/{id}/retrospective` | Post-incident retro | UNVERIFIED |

---

## 4. Slack Metadata and Conversation Association

### Documented Schema Properties

```json
{
  "id": "UUID (RFC 4122 format)",
  "sequential_id": "12345 (for display as INC-12345)",
  "title": "string",
  "summary": "string",
  "severity": "enum",
  "type": "string",
  "status": "enum",
  "private": "boolean",
  "slack_channel_id": "Cxxxxx (nullable)",
  "slack_channel_name": "string",
  "slack_channel_url": "https://rootly.com/slack/channels/Cxxxxx",
  "slack_channel_deep_link": "slack://channel?channel=Cxxxxx",
  "slack_channel_archived": "boolean",
  "slack_last_message_ts": "1234567890.123456"
}
```

### Key Corrections

1. **UUID Format**: Example UUIDs in the original report (`abcd-1234-efgh-5678`) are NOT valid RFC 4122 UUIDs. Real UUIDs follow specific byte patterns (including version bits).

2. **Status Names**: The original report claimed statuses "started" and "in_triage". The actual documented Rootly statuses should be verified against current API schema.

3. **Thread Association**: The claim that Rootly lacks `thread_ts` field is **UNVERIFIED**. RunbookAI's own `SlackMessageRef` interface includes `threadTs: MessageTs | null`, indicating thread-level association is possible.

4. **Channel Creation**: Channels are created "via Smart Defaults" but this is **configurable** - not all incidents may get dedicated channels.

---

## 5. Evidence and Limitations

| Finding | Status | Evidence Source | Limitations |
|---------|--------|-----------------|-------------|
| Incident creation via slash command | DOCUMENTED | Rootly docs: Slack integration, slash commands | Cannot observe actual API payload without live access |
| Modal form fields | DOCUMENTED | Rootly docs: Creating Incidents via Slack | Field options vary by organization configuration |
| Dedicated Slack channel auto-created | DOCUMENTED | Rootly docs: Incident Channels, Smart Defaults | Channel naming configurable with Liquid variables |
| slack_channel_id stored on incident | DOCUMENTED | Rootly API schema in swagger.json | API rate-limited (verify actual limits) |
| Alert deduplication | DOCUMENTED | Rootly docs: Alert Deduplication | Only works for alerts, not plain Slack messages (CRITICAL CORRECTION) |
| Messages → Timeline via 📌 emoji | DOCUMENTED | Rootly docs: Emoji Shortcuts | Requires Rootly bot in channel |
| AI Assistant provides catch-up summaries | INFERRED | Landing page HTML | Behavior may vary by AI configuration |
| Status transitions recorded with timestamps | DOCUMENTED | Rootly docs: Incident Lifecycle | `resolved_at = mitigated_at` if skip mitigation not verified |
| Private incidents create private channels | DOCUMENTED | Rootly docs: Slack integration | Requires channels:write scope or admin bypass |

---

## 6. RunbookAI Architectural Implications

### Key Differences from RunbookAI Implementation

| Aspect | Rootly Architecture | RunbookAI Architecture |
|--------|---------------------|------------------------|
| **Primary entity** | Incident (Triage → Started → Mitigated → Resolved → Closed) | Investigation (Detected → Investigating → Identified → Mitigating → Monitoring → Resolved → Closed/Cancelled) |
| **Slack association** | Stored on incident: `slack_channel_id`, `slack_channel_name`, `slack_channel_url` | Stored in `IncidentProps.channelId` and `SlackMessageRef.threadTs` |
| **Duplicate detection** | Alert-level deduplication via stable keys | Channel-thread-user level with 30-minute window (different algorithm) |
| **Timeline source** | Timeline events + AI Scribe | Evidence items from collectors + domain events |
| **Lifecycle states** | 6 core states | 8 states including Monitoring |
| **Private incidents** | Separate investigation | Channel privacy follows incident visibility |

### Recommendations for RunbookAI

1. **Add `slack_channel_deep_link`** to incident metadata for direct Slack navigation (Rootly stores this).

2. **Implement AI Scribe pattern** for conversation summarization (Rootly uses this for catch-up).

3. **Add alert-level deduplication** before investigation creation (Rootly has this at ingestion).

4. **Consider channel-scoped status** like Rootly's `slack_channel_archived`.

5. **Store `slack_last_message_ts`** for conversation freshness tracking (Rootly does this).

---

## 7. Unanswered Questions (Research Gaps)

The following questions remain **UNVERIFIED** and require access to actual Rootly documentation or test environment:

| Question | Priority | Notes |
|----------|----------|-------|
| How does Rootly handle @-mentions in threads vs. main channel? | High | Does AI get different context based on mention location? |
| What is the exact JSON:API payload schema for POST /v1/incidents? | High | Need to see required/optional fields for programmatic creation |
| How does multi-workspace Enterprise Grid installation affect incident channels? | Medium | Channels created in designated "incident workspace"? |
| What are the rate limits for AI chat in Slack context? | Medium | Per-minute limits, burst capacity |
| How are emoji shortcuts (📌, ⭐, 📝) configured per organization? | Medium | Can they be customized? What conflicts exist? |
| How does Rootly store conversation context for AI analysis? | High | Is message history sent to AI providers? How is it redacted? |
| What happens when multiple teams use the same Slack channel for different incidents? | Medium | Channel ownership model |
| How are status page updates drafted and shared? | Medium | Integration depth with status pages |
| What triggers "Here's what you missed" summaries? | Low | Late joiner catch-up logic |
| How does Rootly handle incident cancellation vs. resolution? | Low | Cancel only during Triage in Rootly? |
| What are Rootly's exact status state names and transitions? | HIGH | Confirmed difference from original report |
| Is thread_ts stored at the incident level or in message references? | HIGH | Rootly may have different schema design |
| Does Rootly distinguish between @Rootly AI Agent and Meeting Scribe? | HIGH | Need to verify if these are separate features |

---

## 8. Corrected Diagrams

### Corrected Incident Status Model

```
DETECTED → INVESTIGATING (→ IDENTIFIED | MITIGATING | RESOLVED | CANCELLED)
       ↳ CANCELLED → CLOSED

INVESTIGATING: Active investigation phase
IDENTIFIED: Problem fully described
MITIGATING: Fix being applied (shown as "Fixing" in UI)
MONITORING: Watching for recurrence
RESOLVED: Underlying incident stopped
CLOSED: Workflow complete
CANCELLED: Incident cancelled before resolution
```

**Note**: This is RunbookAI's model. Rootly's exact status names and transitions require verification.

### Corrected UUID Format

Valid RFC 4122 UUIDs follow this pattern:
- Format: `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx` (v4)
- Version bits indicate UUID version
- Variant bits indicate layout

Example: `550e8400-e29b-41d4-a716-446655440000`

---

## 9. Summary of Corrections

1. **INVALID UUID EXAMPLE**: The example `abcd-1234-efgh-5678` is not a valid RFC 4122 UUID and was incorrectly presented as such.

2. **STATUS NAMES**: The original report's status names ("started", "in_triage") may be incorrect. RunbookAI uses different names, and Rootly's actual names need verification.

3. **ALERT DEDUPLICATION LIMITATION**: Alert deduplication does NOT apply to Slack message deduplication. These are separate systems.

4. **THREAD ASSOCIATION**: The claim that Rootly lacks thread_ts is UNVERIFIED. Both systems support thread-level association.

5. **CHANNEL CREATION**: Channel creation is configurable; not all incidents necessarily get dedicated channels.

6. **CANCEL BEHAVIOR**: Rootly may only allow cancel during specific states, unlike RunbookAI which allows cancel from any open state.

7. **UNVERIFIED UI ROUTES**: Several UI routes were listed as if verified, but are actually unverified candidates.

8. **RATE LIMITS**: The reported limits (50/min read, 3/min write) are not verified against official Rootly documentation.

---

*This corrected report should be used for research only. Implementation decisions should require verified evidence from official Rootly documentation or an authorized test environment.*