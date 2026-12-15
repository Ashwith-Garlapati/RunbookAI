# Rootly Reverse Engineering: Research Gaps

This document identifies unanswered questions from the audit, the evidence needed to answer each, and their priority for RunbookAI implementation planning.

---

## HIGH Priority Gaps

### RG-H1: Rootly Status State Names and Transitions

**Question**: What are the exact status state names and valid transitions in Rootly?

**Why Important**: RunbookAI has a different lifecycle model (8 states including Monitoring). Misunderstanding Rootly's states could lead to incorrect mapping.

**Evidence Needed**:
- Rootly API documentation for incident status enum
- OpenAPI/Swagger schema for the status field
- Official documentation on lifecycle transitions

**Current Uncertainty**: The original report claimed "started", "in_triage" - these may be incorrect. RunbookAI uses: detected, investigating, identified, mitigating, monitoring, resolved, cancelled, closed.

**Priority**: HIGH

---

### RG-H2: UUID Format Validation for Rootly Incidents

**Question**: Does Rootly use RFC 4122 UUIDs for incident IDs, or a different format?

**Why Important**: The original report showed `abcd-1234-efgh-5678` which is NOT a valid RFC 4122 UUID. This affects integration design and ID parsing.

**Evidence Needed**:
- Sample incident IDs from a test account
- UUID format specification in Rootly API docs
- Database schema or migration that defines ID format

**Current Uncertainty**: The invalid example UUID suggests the report author may have generated a placeholder rather than using a real ID.

**Priority**: HIGH

---

### RG-H3: Thread Association Storage Model

**Question**: How does Rootly store thread_ts at the incident level vs. in message references?

**Why Important**: RunbookAI stores threadTs in `SlackMessageRef`. If Rootly stores it differently, the data models are incompatible.

**Evidence Needed**:
- API schema for `/v1/incidents` showing all fields
- API endpoint for message references (`/v1/incident_events` or similar)
- OpenAPI spec fields related to thread association

**Current Uncertainty**: The original report claimed "No explicit thread_ts field in the incident schema" but this was presented as fact without verification.

**Priority**: HIGH

---

### RG-H4: @Rootly AI Agent vs. Meeting Scribe Distinction

**Question**: Are @Rootly AI Agent and Rootly Meeting Scribe separate features with different capabilities?

**Why Important**: RunbookAI has no equivalent to AI summarizing or meeting transcription features. Understanding this affects competitive analysis.

**Evidence Needed**:
- Rootly documentation on AI features
- Feature comparison in marketing materials
- API endpoints for AI-related functionality

**Current Uncertainty**: The original report mentioned both but didn't clarify the distinction.

**Priority**: HIGH

---

## MEDIUM Priority Gaps

### RG-M1: Multi-Workspace Enterprise Grid Channel Behavior

**Question**: How does multi-workspace Enterprise Grid installation affect incident channels?

**Why Important**: Enterprise Grid installations may route channel creation to specific workspaces. RunbookAI needs to understand this for enterprise customers.

**Evidence Needed**:
- Rootly Enterprise Grid documentation
- Channel creation behavior in multi-workspace testing
- Admin panel settings for workspace selection

**Priority**: MEDIUM

---

### RG-M2: API Rate Limits

**Question**: What are the exact rate limits for Rootly API endpoints?

**Why Important**: The original report cited "50/min read, 3/min write" but this needs verification. RunbookAI needs to handle rate limiting appropriately.

**Evidence Needed**:
- Official Rootly API rate limit documentation
- HTTP 429 response headers from actual API calls
- Rate limit reset behavior

**Priority**: MEDIUM

---

### RG-M3: Cancel Lifecycle Restrictions

**Question**: Can incidents be cancelled from any state, or only during specific phases?

**Why Important**: Rootly's report said "Cancel only during Triage in Rootly" but this may not be accurate. RunbookAI allows cancel from any open state.

**Evidence Needed**:
- Rootly API documentation on cancel endpoint
- State machine diagram for incident lifecycle
- Test with incident in various states

**Priority**: MEDIUM

---

### RG-M4: Emoji Shortcut Configuration

**Question**: How are emoji shortcuts (📌, ⭐, 📝) configured per organization?

**Why Important**: If configurable, RunbookAI needs to understand the range of possible behaviors.

**Evidence Needed**:
- Admin settings for emoji shortcuts
- Organization-level configuration options
- Conflict resolution behavior

**Priority**: MEDIUM

---

### RG-M5: Conversation Context Storage for AI

**Question**: How does Rootly store conversation context for AI analysis?

**Why Important**: RunbookAI needs to understand if message history is sent to AI providers and how redaction works.

**Evidence Needed**:
- AI provider integration documentation
- Privacy policy on message handling
- API data retention settings

**Priority**: MEDIUM

---

## LOW Priority Gaps

### RG-L1: "Here's what you missed" Trigger Logic

**Question**: What triggers the "Here's what you missed" summaries?

**Why Important**: Understanding the trigger conditions affects RunbookAI's catch-up feature design.

**Evidence Needed**:
- User testing in Rootly
- Feature documentation
- UI behavior observation

**Priority**: LOW

---

### RG-L2: Multiple Teams per Channel

**Question**: What happens when multiple teams use the same Slack channel for different incidents?

**Why Important**: Channel ownership model needs understanding for multi-tenant scenarios.

**Evidence Needed**:
- Admin documentation on channel ownership
- Testing with multiple incidents
- Database schema for team-channel relationship

**Priority**: LOW

---

### RG-L3: Status Page Integration Depth

**Question**: How are status page updates drafted and shared?

**Why Important**: RunbookAI doesn't have status page integration, but understanding it affects competitive analysis.

**Evidence Needed**:
- Status page feature documentation
- Integration endpoints
- Draft/publish workflow description

**Priority**: LOW

---

## Evidence Sources Required

To close these gaps, the following evidence types are needed:

| Evidence Type | Priority | Description |
|---------------|----------|-------------|
| Official API Schema | HIGH | OpenAPI/Swagger JSON from docs.rootly.com |
| Status Enum Values | HIGH | Exact status field values in incident schema |
| UUID Format Spec | HIGH | Whether Rootly uses RFC 4122 UUIDs |
| Rate Limit Docs | MEDIUM | Official rate limit documentation |
| Enterprise Grid Docs | MEDIUM | Multi-workspace behavior specification |
| AI Feature Docs | HIGH | AI Agent and Meeting Scribe documentation |
| Channel Creation Config | HIGH | How and when channels are created |
| Emoji Shortcut Settings | LOW | Organization-level shortcut configuration |
| Cancel Transition Rules | MEDIUM | State machine for cancellation |
| Conversation Storage | MEDIUM | How message history is preserved for AI |

---

## Gap Resolution Checklist

- [ ] RG-H1: Status names and transitions verified against official docs
- [ ] RG-H2: UUID format validated with sample IDs
- [ ] RG-H3: Thread association storage model documented
- [ ] RG-H4: AI Agent vs Meeting Scribe distinction confirmed
- [ ] RG-M1: Enterprise Grid channel behavior documented
- [ ] RG-M2: API rate limits verified from official source
- [ ] RG-M3: Cancel restrictions confirmed via docs/testing
- [ ] RG-M4: Emoji shortcut configuration options listed
- [ ] RG-M5: Conversation context storage documented
- [ ] RG-L1: "Here's what you missed" trigger logic identified
- [ ] RG-L2: Multi-team channel ownership documented
- [ ] RG-L3: Status page integration documented

---

## Next Steps for Research

1. **Contact Rootly Support**: Request access to API documentation or sandbox environment
2. **Review Swagger.json**: Verify actual schema fields and enum values
3. **Enterprise Customer Check**: If applicable, verify multi-workspace behavior
4. **Competitive Analysis**: Document AI features for RunbookAI roadmap

---

*This research gaps document should be updated as new evidence becomes available. The gap priorities may shift based on business requirements and implementation plans.*