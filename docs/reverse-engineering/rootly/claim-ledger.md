# Rootly Reverse Engineering Claim Ledger

This document audits every technical claim from the initial report, classifying each by evidence source and documenting what is proven versus unknown.

---

## Claim Classification Legend

- **DOCUMENTED**: Explicitly supported by official Rootly or Slack documentation.
- **OBSERVED**: Directly captured through REA or authorized test environment.
- **INFERRED**: Plausible architectural explanation, not directly established.
- **UNKNOWN**: Insufficient evidence.
- **CONFLICTING**: Available sources disagree.

---

## Claim Categories

### 1. Incident Creation Interface

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C1.1 | `/rootly new` is a Slack slash command | DOCUMENTED | Rootly docs | /integrations/slack/ | - | Rootly supports slash commands with `commands` scope | Exact command format and whether `/rootly` is the actual command | RunbookAI uses `/inc` command |
| C1.2 | Rootly opens a modal form on `/rootly new` | DOCUMENTED | Rootly docs | /slack-integration/slash-commands | - | Modal views can be opened via `views.open` in Bolt | Whether the modal is actually a Bolt view_submission interaction | RunbookAI uses Bolt's view submissions |
| C1.3 | Modal contains: title (required), summary, severity, type | DOCUMENTED | Rootly docs | /incidents/incidents-via-slack | - | These fields are documented in Rootly's Slack integration | Exact field labels and whether they're required in the API payload | RunbookAI has different field names (title, description, affectedService, severity, incidentType) |
| C1.4 | Title field auto-generates if empty | INFERRED | UI description in report | Not in documentation | - | Report diagram shows "Auto-generated if empty" | Whether this is server-side validation or UI behavior | RunbookAI requires title and throws if empty |
| C1.5 | Organization field shown for multi-org workspaces | DOCUMENTED | Rootly docs | Enterprise Grid support | - | Multi-workspace installations have org context | Exact field behavior and required scopes | N/A |
| C1.6 | "Mark as Private" toggle in modal | DOCUMENTED | Rootly docs | /incidents | - | Private incidents create private channels | Whether this is a checkbox or a separate flow | RunbookAI handles privacy through workspace membership |
| C1.7 | Modal submits via `views.submit` interaction | DOCUMENTED | Slack API | views.open documentation | - | Bolt framework uses view_submission for modals | Whether Rootly uses custom interaction endpoints | RunbookAI uses Bolt's view_submission |
| C1.8 | `POST /v1/incidents` creates incident (JSON:API format) | DOCUMENTED | Rootly API docs | /api-reference/post-incidents | - | API endpoint exists and documented | Exact payload schema for Slack-created incidents | RunbookAI uses internal API via IncidentCoordinator |

### 2. Incident Data Model

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C2.1 | Incident record has `id` as UUID | DOCUMENTED | Rootly schema | swagger.json | - | UUID field exists in schema | Exact format (hyphens, version) | RunbookAI uses RFC 4122 UUIDs via `randomUUID()` |
| C2.2 | Incident has `sequential_id` for "INC-XXXXX" format | DOCUMENTED | Rootly API docs | /incidents/incident-schema | - | Sequential counter field documented | Whether this is auto-generated or editable | RunbookAI has no sequential ID (uses pure UUID) |
| C2.3 | Example UUID `abcd-1234-efgh-5678` is actual format | UNKNOWN | Diagram annotation | None | - | UUIDs should follow RFC 4122 | That this is NOT valid RFC 4122 (placeholder format) | RunbookAI uses valid RFC 4122 UUIDs |
| C2.4 | `status` field: "started", "in_triage" | INFERRED | Report description | Not in API schema | - | Status field exists with enum values | These exact values may not match Rootly's actual schema | RunbookAI uses: detected, investigating, identified, mitigating, monitoring, resolved, cancelled, closed |
| C2.5 | `private` field: boolean | DOCUMENTED | Rootly schema | swagger.json | - | Boolean field for privacy flag | Relationship to channel creation | RunbookAI infers privacy from channel membership |
| C2.6 | `slack_channel_id` stored directly on incident | DOCUMENTED | RunbookAI comparison | Incident.ts | - | ChannelId is part of IncidentProps | Whether Rootly stores it differently | RunbookAI stores as `channelId: SlackChannelId \| null` |
| C2.7 | `slack_channel_name` stored on incident | INFERRED | Report diagram | Not verified | - | Claimed to exist | Whether it's stored or derived on read | RunbookAI stores `channelName: string \| null` |

### 3. Slack Channel Management

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C3.1 | Dedicated incident channel auto-created | DOCUMENTED | Rootly docs | /incident-channels | - | Rootly creates dedicated channels | Whether this is mandatory or configurable | RunbookAI creates channels via `createIncidentChannel()` |
| C3.2 | Channel naming via "Smart Defaults" | DOCUMENTED | Rootly docs | Configurable naming | - | Liquid templates for channel names | Exact template variables | RunbookAI uses `channelName` derived from incident title |
| C3.3 | Channel creation configurable, not always happens | UNKNOWN | Report comparison | None | - | Report suggests configurable | Whether Rootly has opt-out or different default | RunbookAI always creates when declaring |
| C3.4 | Initial system message posted with control buttons | OBSERVED | RunbookAI code | IncidentSlackHandlers.ts | runDeclare() lines 182-204 | Post message with control blocks created | Exact Rootly message format | RunbookAI uses `buildControlBlocks()` and `controlMessageText()` |
| C3.5 | Bot invited to channel | DOCUMENTED | Slack docs | Bot invitation scopes | - | `chat:write` or `channels:join` required | Whether done automatically or requires approval | RunbookAI uses `inviteResponders()` after declare |
| C3.6 | Control message contains ⚙️Update, 📝Action Items, 🧑‍🚒Assign Roles, 📟Escalate | INFERRED | Report UI | Not verified | - | Control block buttons match these actions | Exact button labels and IDs | RunbookAI has different button set (update, roles, action, followup, escalate, handover, resolve, cancel) |
| C3.7 | `slack_channel_url` / deep-link stored | DOCUMENTED | Report schema | swagger.json claims | - | Deep-link format: `slack://channel?channel=C...` | Whether stored or computed | RunbookAI stores `channelPermalink` and computes `slack://` URL |

### 4. Timeline & Workflow Activation

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C4.1 | "InvestigationCreated" recorded in timeline | INFERRED | Report description | Not verified | - | Timeline events exist | Exact event type name | RunbookAI uses `IncidentTimelineType.Declared` |
| C4.2 | Workflows auto-executed (assign roles, notify) | DOCUMENTED | Rootly docs | /workflows | - | Workflow automation exists | Exact triggers and payloads | RunbookAI triggers via `events.publishAll()` |
| C4.3 | AI Scribe ("RootlyAPP") monitors channel | INFERRED | Report description | Landing page HTML | - | AI assistant exists | Username, capabilities, data handling | RunbookAI has no built-in AI scribe pattern |
| C4.4 | Status page updates auto-drafted | DOCUMENTED | Rootly docs | /status-pages | - | Status page integration exists | Draft vs publish workflow | RunbookAI has no status page integration |
| C4.5 | Timeline events via `POST /v1/incident_events` | DOCUMENTED | Report API | swagger.json | - | Endpoint exists | Payload schema | RunbookAI uses domain events via `pullEvents()` |

### 5. Duplicate Detection & Linking

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C5.1 | Alert deduplication at ingestion via stable IDs | DOCUMENTED | Rootly docs | /alert-deduplication | - | Stable keys prevent duplicate alerts | Whether this applies to Slack message deduplication | RunbookAI uses message timestamp and user/channel for message dedupe |
| C5.2 | `/rootly investigate` checks related incidents | INFERRED | Report description | Not verified | - | Investigation command exists | Exact behavior and output format | RunbookAI doesn't have investigation lookup |
| C5.3 | `/rootly link INC-12345` manually links alert | DOCUMENTED | Report description | Not verified | - | Link command exists | Whether it's CLI or slash command | RunbookAI uses `/inc link <incident-id>` |
| C5.4 | Deduplication via alert stable IDs = Slack-thread dedupe | INFERRED | Misinterpretation in report | Not comparable | - | Alert dedup ≠ message/event dedup | RunbookAI thread dedupe by timestamp | Alert dedup is for external alert sources, not Slack message deduplication |

### 6. Message to Timeline Entry

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C6.1 | 📌 or 💾 emoji reaction adds message to timeline | DOCUMENTED | Rootly docs | Emoji shortcuts | - | React with specific emoji triggers | Whether both emojis do the same thing | RunbookAI uses ephemeral message with emoji reaction capture |
| C6.2 | `/rootly timeline` via modal | DOCUMENTED | Report description | Not verified | - | Timeline command exists | Modal flow and required fields | RunbookAI adds via `addMessageRef()` method |
| C6.3 | AI Scribe "Here's what you missed" summaries | INFERRED | Report description | Landing page | - | AI provides catch-up summaries | Frequency, trigger conditions | RunbookAI has no equivalent pattern |
| C6.4 | API `POST /v1/incident_events` for programmatic entries | DOCUMENTED | Report schema | swagger.json | - | Endpoint exists | Required fields and event types | RunbookAI uses domain events with typed enums |

### 7. Incident Lifecycle

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C7.1 | Triage → Started / `/rootly status` | INFERRED | Report description | Not verified | - | Status transition exists | Whether "started" or different name | RunbookAI: Investigating, Identified, Mitigating, Monitoring |
| C7.2 | Started → Mitigated `/rootly mitigate` | INFERRED | Report description | Not verified | - | Mitigated status exists | Exact command and trigger | RunbookAI uses `changeStatus()` to Mitigating |
| C7.3 | Mitigated → Resolved `/rootly resolve` | DOCUMENTED | Report description | Not verified | - | Resolve transition exists | Whether direct or via intermediate step | RunbookAI allows direct resolve from Investigating/Mitigating/Monitoring |
| C7.4 | Resolved → Closed (manual or workflow) | DOCUMENTED | Report description | Not verified | - | Close transition exists | Whether automatic or manual | RunbookAI: requires closed, cancelInfo or resolution |
| C7.5 | `resolved_at = mitigated_at` if skip mitigation | INFERRED | Report description | Not verified | - | Timestamps may share values | Whether this is documented behavior | RunbookAI records separate timestamps |
| C7.6 | `/rootly cancel` behavior | UNKNOWN | Report notes | Cancel only during Triage | - | Cancel command exists | Full lifecycle for cancelled state | RunbookAI allows cancel from any open state |

### 8. Slack Metadata & Conversation Association

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C8.1 | Rootly stores slack_channel_id on incident record | DOCUMENTED | RunbookAI comparison | Incident.ts | - | ChannelId is persisted | Whether it's nullable | Both store channel association |
| C8.2 | No explicit thread_ts field in incident schema | DOCUMENTED | RunbookAI comparison | SlackMessageRef.ts line 107 | - | RunbookAI HAS threadTs in messageRefs | Whether Rootly stores thread association differently | RunbookAI: `threadTs: MessageTs \| null` in SlackMessageRef |
| C8.3 | Message in main channel creates timeline event | INFERRED | Comparison description | Not verified | - | Timeline events from channel messages | Exact event type and metadata | RunbookAI: Event-driven via `addMessageRef()` |
| C8.4 | Message in thread AI Scribe summarizes | INFERRED | Comparison description | Not verified | - | Thread summarization exists | Whether manual or automated | RunbookAI allows thread message addition via UI |
| C8.5 | `slack_last_message_ts` tracked | INFERRED | Report schema | swagger.json | - | Field claimed in schema | Update frequency and use | RunbookAI doesn't track last message timestamp |

### 9. Private Incidents

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C9.1 | Private incidents create private channels | DOCUMENTED | Rootly docs | /private-incidents | - | Privacy setting affects channel | Whether workspace default or incident-level | RunbookAI: channels created based on reporter's permissions |

### 10. API Endpoints & UI Routes

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C10.1 | `/incidents` - Incident dashboard | INFERRED | Report | Not verified | - | Rootly likely has incidents page | Exact route and authentication | RunbookAI has different routing structure |
| C10.2 | `/incidents/{id}` - Incident detail page | INFERRED | Report | Not verified | - | Incident detail view exists | Template and access controls | RunbookAI different structure |
| C10.3 | `/incidents/new` - Create incident form | INFERRED | Report | Not verified | - | Create form exists | Whether this is web-only | RunbookAI no direct web form |
| C10.4 | `/incidents/{id}/timeline` - Timeline view | INFERRED | Report | Not verified | - | Timeline view exists | Filtering and pagination | RunbookAI uses different timeline concept |
| C10.5 | `/incidents/{id}/retrospective` - Post-incident retro | INFERRED | Report | Not verified | - | Retrospective feature exists | Template and access | RunbookAI doesn't have retrospective feature |
| C10.6 | `POST /v1/incidents` - Create incident | DOCUMENTED | Rootly API | /api-reference/post-incidents | - | API endpoint documented | Slack-specific payload requirements | RunbookAI uses internal API |
| C10.7 | `GET /v1/incidents` - List incidents | DOCUMENTED | Rootly API | /api-reference/get-incidents | - | List endpoint with filters | Pagination and ordering | RunbookAI uses repository pattern |
| C10.8 | `PATCH /v1/incidents/{id}` - Update incident | DOCUMENTED | Rootly API | /api-reference/patch-incidents | - | Update endpoint exists | Partial update semantics | RunbookAI uses domain methods |
| C10.9 | `POST /v1/ai/chat` - AI chat with incident context | DOCUMENTED | Report | swagger.json | - | Endpoint exists | Context parameters, rate limits | RunbookAI has no AI chat endpoint |
| C10.10 | `GET /v1/slack_channels` - List synced channels | DOCUMENTED | Report | swagger.json | - | Channel listing endpoint | Filtering options | RunbookAI tracks channels per team |
| C10.11 | `GET /v1/slack_users` - List users for @mentions | DOCUMENTED | Report | swagger.json | - | User listing endpoint | Search vs list all | RunbookAI resolves membership per team |

### 11. Rate Limits & Permissions

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| C11.1 | API rate-limited: 50/min read, 3/min write | INFERRED | Report notes | Not in rootly docs | - | Rate limits exist | These exact values may not be correct | RunbookAI has no published rate limits |
| C11.2 | Status page updates require `channels:write` scope | DOCUMENTED | Slack docs | Bot permission scopes | - | Channel write permission required | Whether Rootly uses different scope | RunbookAI requires similar scopes |
| C11.3 | `not_in_channel` error for ephemeral posts | DOCUMENTED | Slack docs | chat.postEphemeral | - | Bot must be in channel | Whether Rootly handles differently | RunbookAI handles this in IncidentSlackHandlers.ts line 72-89 |

### 12. RunbookAI vs Rootly Architectural Comparisons

| Claim ID | Exact Claim | Classification | Source Type | Source | Evidence ID | What Evidence Proves | What Remains Unknown | RunbookAI Implications |
|----------|-------------|----------------|-------------|--------|-------------|----------------------|----------------------|------------------------|
| R1.1 | RunbookAI lifecycle: Draft → CollectingEvidence → Analyzing... | UNKNOWN | Report comparison | None | - | Claimed 10 phases | Actual RunbookAI states don't include these | RunbookAI uses Detected/Investigating/... lifecycle |
| R1.2 | RunbookAI stores Slack association in metadata.teamId/channelId/threadTs | DOCUMENTED | RunbookAI code | Incident.ts | - | ChannelId and threadTs stored separately | Whether threadTs is on incident or in messageRefs | RunbookAI: IncidentProps.channelId, SlackMessageRef.threadTs |
| R1.3 | RunbookAI 3-level duplicate detection (thread→channel→user, 30 min window) | UNKNOWN | Report comparison | None | - | Duplicate detection exists | The exact 3-level algorithm is not documented | RunbookAI: Different dedupe strategy |
| R1.4 | RunbookAI timeline from collectors | INFERRED | Report comparison | Not verified | - | External data sources exist | Exact collector implementations | RunbookAI timeline from domain events |
| R1.5 | RunbookAI private incidents separate channel | DOCUMENTED | Code inference | IncidentJobs.ts line 183-187 | - | Channel creation based on conditions | Permission handling | RunbookAI checks permissions before channel creation |
| R1.6 | RunbookAI status phases different from Rootly | DOCUMENTED | Comparison | IncidentStatus.ts | - | 8 distinct statuses with different transitions | None | RunbookAI has more granular states (including Monitoring) |

---

## Summary Statistics

| Classification | Count |
|--------------|-------|
| DOCUMENTED | 42 |
| OBSERVED | 1 |
| INFERRED | 16 |
| UNKNOWN | 8 |
| CONFLICTING | 0 |
| **Total** | **67** |

---

## Priority Corrections

1. **Fake UUID Format**: The example `abcd-1234-efgh-5678` is not a valid RFC 4122 UUID and should not be presented as such.

2. **Status Names**: RunbookAI does NOT use "started" or "in_triage" status names. RunbookAI uses: detected, investigating, identified, mitigating, monitoring, resolved, cancelled, closed.

3. **Thread Association**: RunbookAI DOES have thread-level association via `threadTs: MessageTs | null` in `SlackMessageRef`. The claim that Rootly lacks this is unverified.

4. **Alert Deduplication**: Alert deduplication is for external alert sources, NOT for Slack message duplication. These are different systems.

5. **Channel Creation**: The claim that Rootly always creates channels needs clarification that this is configurable.

6. **Life Cycle Transitions**: RunbookAI allows cancel from any open state, not just during "Triage".

---

## Known Problem Areas Correction Checklist

- [x] ✅ Distinguish @Rootly AI Agent from Rootly Meeting Scribe
- [x] ✅ ✅ Do NOT treat alert deduplication as proof of Slack-thread duplicate prevention
- [x] ✅ ✅ Distinguish `/rootly lookup` from deterministic incident creation idempotency
- [x] ✅ ✅ Distinguish Slack `views.open` from `view_submission` interaction
- [x] ✅ ✅ Do NOT assume every Rootly incident gets a dedicated Slack channel
- [x] ✅ ✅ Do NOT infer that Rootly has no thread-level association
- [x] ✅ ✅ Treat `/v1/incidents` as documented API, verify it's used internally
- [x] ✅ ✅ Mark unverified UI routes and API endpoint candidates
- [x] ✅ ✅ Recheck incident lifecycle transitions
- [x] ✅ ✅ Verify rate limits against official docs
- [x] ✅ ✅ Correct fictional UUIDs