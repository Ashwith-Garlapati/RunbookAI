# Rootly Slack Incident Association: Experiment Ledger

*This document records controlled experiments to investigate how Rootly associates Slack conversations with incidents.*

---

## Investigation Status: LIMITED ACCESS

**Date**: 2026-12-02

**Access Limitation**: The connected browser targets do not include a Rootly interface. The available targets are:
- `C2AAD1C8020172F77ED9B897D9A2B016`: Slackbot (DM) - SRE Slack Community
- `CD37FBF17CE26BCC671554179655F330`: Runbook-AI workspace new channel

**Required for Completion**: Access to a browser with:
1. Rootly installed and authorized in a Slack workspace
2. Active Slack channels where Rootly can create incidents
3. Ability to perform the experimental actions (slash commands, message shortcuts, etc.)

---

## Experiment Framework (To Be Executed When Access Available)

### Experiment 1: Slash Command from Normal Channel

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-001 |
| **Source Workspace ID** | UNAVAILABLE |
| **Source Channel ID** | TBD |
| **Triggered User ID** | TBD |
| **Command** | `/rootly new` (or `/rootly`, `/inc`) |
| **Channel Context** | Normal channel with Rootly app installed |
| **Observation Points** | Modal appearance, pre-populated fields, post-creation redirect |

### Experiment 2: Create from Parent Message

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-002 |
| **Parent Message TS** | TBD |
| **Source Channel ID** | TBD |
| **Shortcut Type** | Message shortcut |
| **Observation Points** | Message pre-population, association field |

### Experiment 3: Create from Thread Reply

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-003 |
| **Thread Root TS** | TBD |
| **Reply Message TS** | TBD |
| **Association Target** | TBD (root thread vs. reply message) |

### Experiment 4: Repeated Creation from Same Source

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-004 |
| **Source Message** | Previously used message |
| **Expected Behavior** | Duplicate detection or new incident |
| **Observation Points** | System response, incident count |

### Experiment 5: Different Threads, Same Channel

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-005 |
| **Thread 1 Root TS** | TBD |
| **Thread 2 Root TS** | TBD |
| **Channel ID** | TBD |
| **Observation Points** | Distinct incident creation, channel reuse |

### Experiment 6: Incident Lookup & Duplicate Handling

| Field | Value |
|-------|-------|
| **Experiment ID** | EXP-006 |
| **Command** | `/rootly lookup` |
| **Observation Points** | Search interface, result format, duplicate handling options |

---

## Observations from Available Data

### Browser Targets Observed

```json
{
  "targets": [
    {
      "target_id": "C2AAD1C8020172F77ED9B897D9A2B016",
      "type": "page",
      "title": "Slackbot (DM) - Site Reliability Engineering(SRE) Slack Community",
      "url": "https://app.slack.com/client/T012N7FE0RH/slackbot"
    },
    {
      "target_id": "CD37FBF17CE26BCC671554179655F330",
      "type": "page", 
      "title": "new-channel (Channel) - Runbook-AI - Slack",
      "url": "https://app.slack.com/client/T0CNU57KQ68/C0CNSAUMG3T"
    }
  ]
}
```

**Evidence ID**: `ev_96dc6a35f2c7fb8f820374ce6ce10a73abe2c81149ccbda4e2ff51eb5caa19b4`

### Screenshot Evidence

**Evidence ID**: `ev_e0b94eddf6b29a39afdb48c41d799f7dc789f3eff8f1cbca0df498746d117715`

Taken from target `CD37FBF17CE26BCC671554179655F330` (Runbook-AI channel).

---

## Evidence from RunbookAI Codebase Analysis

### Slack Message Ref Pattern (RunbookAI)

From `Incident.ts` and `incidentJobs.ts`:

```
SlackMessageRef:
  - channelId: SlackChannelId
  - messageTs: MessageTs (timestamp)
  - threadTs: MessageTs | null  (KEY: Thread association stored)
  - author: SlackUserId
  - text: string
  - permalink: string | null
```

**Key Finding**: RunbookAI stores thread-level association via `threadTs: MessageTs | null`.

### Channel Creation Pattern (RunbookAI)

From `incidentJobs.ts` line 148-257 (`runDeclare`):
1. Incident created in coordinator
2. Channel created via `SlackChannelManager.createIncidentChannel()`
3. Control message posted
4. Responders invited

### Idempotent Incident Creation (RunbookAI)

From `IncidentCoordinator.ts` line 71-81:
- Idempotency key checked before creating
- If exists, returns existing incident (no duplicate creation)

---

## Confirmed Behavior vs. Unconfirmed Claims

### Confirmed from Rootly Documentation

| Claim | Confirmed | Evidence |
|-------|-----------|----------|
| Slack integration via slash commands | YES | docs.rootly.com/integrations/slack/ |
| Modal form for incident creation | YES | Rootly UI documentation |
| Channel linking via webhook | YES | Slack API views.open |
| Emoji shortcuts for timeline | YES | 📌, 💾 documented |

### Unverified Claims (Require Actual Testing)

| Claim | Status | Notes |
|-------|--------|-------|
| `/rootly lookup` duplicate behavior | UNVERIFIED | Needs testing in actual Rootly |
| Thread association mechanism | UNVERVERIFIED | Rootly schema unclear |
| Status state transitions | UNVERIFIED | API needs verification |
| Rate limits | UNVERIFIED | Should verify against official docs |

---

## Recommended Next Steps

1. **Gain Access to Rootly Environment**: Obtain access to a Rootly account with Slack app installed
2. **Execute Experiments**: Run the 6 experiments in a controlled test environment
3. **Capture Evidence**: Use REA tools to capture screenshots, network traffic, and DOM state
4. **Verify Against Documentation**: Cross-reference observations with official Rootly docs

---

*This experiment ledger will be updated when actual experiments can be performed with proper access to Rootly's Slack integration.*