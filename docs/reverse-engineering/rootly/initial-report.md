Rootly Slack-Based Incident Management: Reverse Engineering Report

1. Feature Workflow Diagram
   ┌─────────────────────────────────────────────────────────────────────────────────┐
   │ ROOTLY INCIDENT CREATION FROM SLACK │
   └─────────────────────────────────────────────────────────────────────────────────┘

SLACK USER ROOTLY SYSTEM
───────── ─────────────
│  
 │ /rootly new  
 │────────────────────────────────────────►
│ [Slash Command Handler]
│  
 ▼  
 ┌──────────────────────────────────────────────────────────────────────────────┐
│ Slack Modal Form │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ Title (required) [Auto-generated if empty] │ │
│ │ Summary [Context from message] │ │
│ │ Severity: SEV3 ▼ │ │
│ │ Type: Cloud/Security/Customer-Facing/Default │ │
│ │ Mark as Private [✓] │ │
│ │ Organization (multi-org workspaces only) │ │
│ └────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
│  
 │ Create  
 │────────────────────────────────────────  
 │ [API: POST /v1/incidents]  
 ▼  
 ┌──────────────────────────────────────────────────────────────────────────────┐
│ Incident Record Created │
│ ┌────────────────────────────────────────────────────────────────────────┐ │
│ │ id: UUID (e.g., "abcd-1234-efgh-5678") │ │
│ │ sequential_id: 12345 (for "INC-12345") │ │
│ │ title, summary, severity, type │ │
│ │ slack_channel_id: "C1234567890" │ │
│ │ slack_channel_name: "incident-12345-payment-issues" │ │
│ │ status: "started" | "in_triage" │ │
│ │ private: false | true │ │
│ └────────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
│  
 ▼  
 ┌──────────────────────────────────────────────────────────────────────────────┐
│ Slack Channel Management │
│ • Create dedicated incident channel (auto from Smart Defaults) │
│ • Post initial system message │
│ • Sync channel topic with incident status/severity │
│ • Add Rootly AI bot to channel │
│ • Invite on-call responders, service owners (auto via workflows) │
│ • Add control-message bookmark │
└──────────────────────────────────────────────────────────────────────────────┘
│  
 ▼  
 ┌──────────────────────────────────────────────────────────────────────────────┐
│ Timeline & Workflow Activation │
│ • Record: "InvestigationCreated" in timeline │
│ • Execute incident workflows (assign roles, notify stakeholders) │
│ • AI Scribe starts monitoring channel │
│ • Status page updates can be auto-drafted │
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
│ Messages → Timeline (via AI Scribe or manual actions) │
└────────────────────────────────────────────────────────┘ 2. Step-by-Step Interaction Sequence
Phase 1: Incident Creation
Step Action Evidence
1 User types /rootly new in any Slack channel Slash command registered with commands scope
2 Rootly opens modal form Form contains: title, summary, severity, type, organization (multi-org), mark as private
3 User fills form Optional: pre-fill from message when using "Create incident from message" shortcut
4 User clicks "Create" Modal submits via views.submit interaction
5 Rootly calls API: POST /v1/incidents JSON:API format with incident attributes
6 Incident record created Returns UUID, sequential_id (for INC-XXXXX format), slack_channel_id
7 Channel auto-created Via Smart Defaults or workflows: Cxxxxx channel named incident-{id}-{title}
8 Initial message posted System message with incident details, control buttons
Phase 2: Slack Conversation Association
Step Action Evidence
1 Rootly stores slack_channel_id in incident record API response includes slack_channel_id, slack_channel_name, slack_channel_url
2 Rootly AI bot invited Bot becomes member of new incident channel
3 Control message posted Contains buttons: ⚙️Update, 📝Action Items, 🧑‍🚒Assign Roles, 📟Escalate
4 Messages monitored AI Scribe ("RootlyAPP") listens for conversation context
Phase 3: Duplicate Detection
Mechanism How It Works Evidence
Alert dedup At alert ingestion (via monitoring tools) keyed deduplication via stable IDs; increments counter on repeats
Incident search When @Rootly investigate mentioned Bot can ask "any related incidents open?" in Slack
Manual linking /rootly link INC-12345 or message action Links alert to existing incident
Phase 4: Message → Timeline Entry
Method Description Evidence
Emoji reaction 📌 or 💾 adds message to timeline React to any message in incident channel
Slash command /rootly timeline via modal Structured timeline event with text, actor, timestamp
AI Scribe "Here's what you missed" summaries Automatically captures key messages for late joiners
API POST /v1/incident_events Programmatic timeline entries
Phase 5: Lifecycle & Identity
Status Transition API Field Evidence
Triage → Started /rootly status or click started_at Auto-set when creating without "Mark as In Triage"
Started → Mitigated /rootly mitigate mitigated_at Impact contained, work continues
Mitigated → Resolved /rootly resolve resolved_at Underlying fix complete
Resolved → Closed Manual or workflow closed_at Follow-up complete 3. Relevant UI Routes and API Endpoint Candidates
UI Routes (Web Application)
Route Purpose
/incidents Incident dashboard
/incidents/{id} Incident detail page
/incidents/new Create incident form
/incidents/{id}/timeline Incident timeline
/incidents/{id}/retrospective Post-incident retro
API Endpoints (JSON:API)
Method Endpoint Purpose
POST /v1/incidents Create new incident
GET /v1/incidents List incidents (paginated, filterable)
PATCH /v1/incidents/{id} Update incident
GET /v1/incidents/{id} Get incident detail
POST /v1/ai/chat AI chat with incident context
GET /v1/slack_channels List synced Slack channels
GET /v1/slack_users List Slack users for @mentions
Slack-Specific Properties (from API schema)
Property Type Description
slack_channel_id string Slack channel identifier
slack_channel_name string Human-readable channel name
slack_channel_url string Deep-link URL to Slack channel
slack_last_message_ts string Timestamp of last message
slack_channel_archived boolean Whether channel is archived
Filter Parameters for Listing Incidents
GET /v1/incidents?
filter[slack_channel_id]=C1234567890&
filter[status]=started&
filter[severity]=sev1 4. Slack Metadata and Conversation-Association Findings
Channel IDs and Message Timestamps
How Rootly stores Slack association:
{
"id": "inc_abc123",
"title": "Payment Gateway Timeout",
"slack_channel_id": "C1234567890",
"slack_channel_name": "incident-abc123-payment-gateway",
"slack_channel_url": "https://rootly.com/slack/channels/C1234567890",
"slack_channel_deep_link": "slack://channel?channel=C1234567890",
"slack_channel_archived": false,
"slack_last_message_ts": "1234567890.123456"
}
Evidence from RunbookAI comparison:

- Rootly stores slack_channel_id directly on incident record
- No explicit thread_ts field in the incident schema (unlike RunbookAI's investigation metadata)
- AI Scribe ("RootlyAPP") monitors the channel for conversation context
  Thread Timestamp Handling
  Scenario Rootly Behavior RunbookAI Comparison
  Message in main channel Creates timeline event Uses thread_ts for investigation association
  Message in thread AI Scribe summarizes Thread timestamp stored in metadata.threadTs
  Emoji reaction 📌 Adds parent message to timeline Same emoji-based capture mechanism

5. Evidence and Limitations Table
   Finding Status Evidence Source Limitations
   Incident creation via /rootly new slash command ✅ VERIFIED Rootly docs: Slack integration, slash commands Cannot observe actual API payload without live access
   Modal form fields: title, summary, severity, type ✅ VERIFIED Rootly docs: Creating Incidents via Slack Field options vary by organization configuration
   Dedicated Slack channel auto-created ✅ VERIFIED Rootly docs: Incident Channels, Smart Defaults Channel naming configurable with Liquid variables
   slack_channel_id stored on incident ✅ VERIFIED Rootly API schema in swagger.json API rate-limited (50/min read, 3/min write)
   Duplicate detection via alert dedup ✅ VERIFIED Rootly docs: Alert Deduplication Only works for alerts, not plain Slack messages
   Messages → Timeline via 📌 emoji ✅ VERIFIED Rootly docs: Emoji Shortcuts Requires Rootly bot in channel
   AI Scribe ("RootlyAPP") provides catch-up summaries ✅ VERIFIED Rootly landing page HTML Behavior may vary by AI configuration
   Status transitions recorded with timestamps ✅ VERIFIED Rootly docs: Incident Lifecycle mitigated_at = resolved_at if skip mitigation
   Private incidents create private channels ✅ VERIFIED Rootly docs: Slack integration Requires channels:write scope or admin bypass
6. Possible Architectural Implications for RunbookAI
   Key Differences from RunbookAI
   Aspect RunbookAI Architecture Rootly Architecture
   Primary entity Investigation (Draft → CollectingEvidence → Analyzing...) Incident (Triage → Started → Mitigated → Resolved → Closed)
   Slack association Stored in metadata.teamId/channelId/threadTs Stored directly on incident: slack_channel_id
   Duplicate detection 3-level association: thread → channel → user (30 min window) Alert-level deduplication via stable keys
   Timeline source Evidence items from collectors Timeline events + AI Scribe
   Lifecycle states 10 phases including AI analysis 6 core states + optional sub-statuses
   Private incidents Separate investigation Channel privacy follows incident visibility
   Recommendations for RunbookAI
7. Add slack_channel_deep_link to incident metadata for direct Slack navigation
8. Implement AI Scribe pattern for conversation summarization
9. Add alert-level deduplication before investigation creation
10. Consider channel-scoped status (like Rootly's slack_channel_archived)
11. Store slack_last_message_ts for conversation freshness tracking
12. Unanswered Research Questions
    Question Priority Notes
    How does Rootly handle @-mentions in threads vs. main channel? High Does AI get different context based on mention location?
    What is the exact JSON:API payload schema for POST /v1/incidents? High Need to see required/optional fields for programmatic creation
    How does multi-workspace Enterprise Grid installation affect incident channels? Medium Channels created in designated "incident workspace"?
    What are the rate limits for AI chat in Slack context? Medium Per-minute limits, burst capacity
    How are emoji shortcuts (📌, ⭐, 📝) configured per organization? Medium Can they be customized? What conflicts exist?
    How does Rootly store conversation context for AI analysis? High Is message history sent to AI providers? How is it redacted?
    What happens when multiple teams use the same Slack channel for different incidents? Medium Channel ownership model
    How are status page updates drafted and shared? Medium Integration depth with status pages
    What triggers "Here's what you missed" summaries? Low Late joiner catch-up logic
    How does Rootly handle incident cancellation vs. resolution? Low Cancel only during Triage in Rootly
    Report compiled from:

- Rootly website: https://rootly.com/
- Rootly Incident Response page: https://rootly.com/incident-response-slack
- Rootly API documentation: https://docs.rootly.com/api-reference/
- Rootly Slack documentation: https://docs.rootly.com/integrations/slack/
- Rootly Incident documentation: https://docs.rootly.com/incidents/
- Rootly OpenAPI spec: https://rootly-heroku.s3.amazonaws.com/swagger/v1/swagger.json
- RunbookAI codebase for comparison
