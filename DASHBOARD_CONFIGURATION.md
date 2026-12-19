# Required Dashboard Configurations

This document lists the manual configurations required in **Supabase Dashboard** and **Slack App Dashboard** before the authentication flow works end-to-end.

---

## Supabase Dashboard

### 1. Enable Slack OIDC Provider
1. Go to **Authentication → Providers**
2. Find **Slack (OIDC)** and toggle **Enabled**
3. Fill in:
   - **Client ID**: Your Slack App's Client ID (from Slack App → Basic Information)
   - **Client Secret**: Your Slack App's Client Secret
4. Save

### 2. Configure OIDC Redirect URLs
In the Slack OIDC provider settings, add these redirect URLs:
```
https://<your-supabase-project>.supabase.co/auth/v1/callback
http://localhost:3000/auth/callback   (for local dev)
```
> These must match exactly what you configure in Slack App → OAuth & Permissions → Redirect URLs.

### 3. Email Templates — OTP Token (not Magic Link)
Go to **Authentication → Email Templates** and update **Confirm Signup** (and any OTP-related templates):
- **Template body must contain**: `{{ .Token }}`
- **Do NOT use**: `{{ .ConfirmationURL }}` (that's for magic links)
- Example OTP email body:
  ```
  Your RunbookAI verification code is: {{ .Token }}
  
  This code expires in 10 minutes.
  ```
> Supabase uses `{{ .Token }}` for the 6-digit OTP code. The magic link variable `{{ .ConfirmationURL }}` will NOT work for passwordless OTP flow.

### 4. Disable Unwanted Providers
In **Authentication → Providers**, disable:
- Google
- GitHub
- Any other providers not in use

### 5. Service Role Key (Backend Only)
In **Project Settings → API**, copy the **service_role** key (not anon).
Add to `backend/.env`:
```
SUPABASE_SERVICE_ROLE_KEY=<service_role_key>
```
⚠️ **NEVER** expose this key to the frontend. It's only used by backend routes for JWT verification and admin operations.

---

## Slack App Dashboard

### 1. OAuth & Permissions
Go to **OAuth & Permissions** and configure:

**Redirect URLs** (must match Supabase OIDC redirect + Bolt OAuth):
```
https://<your-supabase-project>.supabase.co/auth/v1/callback
https://<your-backend-domain>/slack/oauth_redirect
http://localhost:3000/auth/callback
http://localhost:4000/slack/oauth_redirect
```

**Bot Token Scopes** (required):
```
channels:history
channels:read
channels:manage
groups:history
groups:read
chat:write
im:write
im:read
mpim:write
mpim:read
reactions:read
reactions:write
users:read
users:read.email      ← REQUIRED for email lookup
commands
app_mentions:read
```

**User Token Scopes** (for OIDC):
```
openid
email
profile
```

### 2. OpenID Connect (OIDC)
Go to **OpenID Connect** and enable it.
- The redirect URLs here should match the ones in OAuth & Permissions.
- This enables the `slack_oidc` provider in Supabase.

### 3. Event Subscriptions
If using Slack Events (not strictly required for auth but needed for app functionality):
- Enable Events
- Request URL: `https://<your-backend-domain>/slack/events`
- Subscribe to bot events as needed (e.g., `app_mention`, `message.channels`)

### 4. Interactivity & Shortcuts
- Interactivity: ON
- Request URL: `https://<your-backend-domain>/slack/interactions`

### 5. App Manifest (Reference)
```yaml
display_information:
  name: RunbookAI
  description: Incident management for Slack
  background_color: "#4A154B"
features:
  bot_user:
    display_name: RunbookAI
    always_online: true
  slash_commands:
    - command: /runbook
      description: Create or view runbooks
      usage_hint: [incident-name]
oauth_config:
  redirect_urls:
    - https://<your-backend-domain>/slack/oauth_redirect
    - https://<your-supabase-project>.supabase.co/auth/v1/callback
  scopes:
    bot:
      - channels:history
      - channels:read
      - channels:manage
      - groups:history
      - groups:read
      - chat:write
      - im:write
      - im:read
      - mpim:write
      - mpim:read
      - reactions:read
      - reactions:write
      - users:read
      - users:read.email
      - commands
      - app_mentions:read
    user:
      - openid
      - email
      - profile
settings:
  event_subscriptions:
    request_url: https://<your-backend-domain>/slack/events
    bot_events:
      - app_mention
      - message.channels
  interactivity:
    is_enabled: true
    request_url: https://<your-backend-domain>/slack/interactions
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: true
```

---

## Environment Variables Checklist

### Backend (`backend/.env`)
```env
# Supabase
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service_role_key>  # REQUIRED - backend only

# Slack App
SLACK_SIGNING_SECRET=<signing_secret>
SLACK_CLIENT_ID=<client_id>
SLACK_CLIENT_SECRET=<client_secret>
SLACK_REDIRECT_URI=https://<your-backend-domain>/slack/oauth_redirect
SLACK_STATE_SECRET=<random-32-char-string>  # For OAuth state encryption

# Encryption (for bot token storage)
ENCRYPTION_KEY=<32-byte-base64-key>  # Generate: openssl rand -base64 32

# MongoDB
MONGODB_URI=mongodb://localhost:27017/runbookai

# Backend URL (for CORS, webhooks)
BACKEND_URL=https://<your-backend-domain>
```

### Frontend (`frontend/.env`)
```env
NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon_key>
NEXT_PUBLIC_BACKEND_URL=https://<your-backend-domain>
```

---

## Verification Steps

After configuring all dashboards:

1. **Test Slack OIDC Flow**:
   - Go to `http://localhost:3000`
   - Click "Continue with Slack"
   - Should redirect to Slack → authorize → back to `/auth/callback` → `/workspace-selector` or `/app`

2. **Test Email OTP Flow**:
   - Enter email → "Continue with email"
   - Check inbox for 6-digit code (using `{{ .Token }}` template)
   - Enter code → should resolve workspaces same as Slack path

3. **Test Workspace Resolution**:
   - If workspace connected → redirect to `/app`
   - If not connected → redirect to `/connect-workspace` with option to request access

4. **Test Admin Approval Flow**:
   - Try connecting a workspace where app isn't installed
   - Should show "Request Access" → admin installs via `/slack/install`
   - After install, user can select workspace

---

## Common Pitfalls

| Issue | Cause | Fix |
|-------|-------|-----|
| `invalid_token` on callback | Redirect URL mismatch | Verify exact match in Supabase, Slack, and `.env` |
| Email shows magic link not OTP | Wrong template variable | Use `{{ .Token }}` not `{{ .ConfirmationURL }}` |
| `users:read.email` scope missing | Forgot to add scope | Add in Slack App → OAuth & Permissions → Bot Token Scopes |
| Backend fails startup | Missing `SUPABASE_SERVICE_ROLE_KEY` | Add service role key to `backend/.env` |
| Bolt OAuth fails | `SLACK_REDIRECT_URI` missing | Set in `backend/.env` to match Slack App redirect URL |
| Rate limited on workspace lookup | Slack API limits | Backend handles with retry-after; ensure bot token valid |
| "Workspace not connected" after install | Installation not persisted | Check MongoDB `installations` collection; verify Bolt `installerOptions.redirectUriPath` |

---

## Security Notes

- **Service Role Key**: Backend only. Used for `supabaseAdmin.auth.getUser()` to verify JWTs per-request.
- **Bot Tokens**: Encrypted at rest via `tokenCrypto.ts` (`encryptToken`/`decryptToken`). Never logged.
- **Frontend**: Uses only `NEXT_PUBLIC_SUPABASE_ANON_KEY` — cannot bypass RLS or admin APIs.
- **Workspace Resolution**: Always server-side. Client-provided `teamId` is re-verified against Slack + membership store.
- **Identity Linking**: Supabase handles linking when same verified email used across Slack OIDC + Email OTP.