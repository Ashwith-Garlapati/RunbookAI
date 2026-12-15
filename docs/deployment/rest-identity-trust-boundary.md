# REST Identity Trust Boundary — Gateway-to-Backend

**Milestone 1, Item 4 — Production REST Identity Trust**

Status of this document: the **backend side** of the trust boundary is fully
implemented and tested (Item 4). The **gateway side is a deployment
requirement and is NOT implemented in this repository** — see
[Remaining deployment dependency](#remaining-deployment-dependency).

## Trust model

```
┌──────┐   1. authenticate user     ┌─────────────┐   3. verify signed     ┌─────────┐
│ User │ ─────────────────────────► │   Gateway    │ ─────────────────────► │ Backend │
└──────┘   2. verify team membership │  (deployed   │   assertion + serve    │  (API)  │
            (IdP / membership)       │   in front)  │   /api/incidents,      └─────────┘
                                     └─────────────┘   /api/team
```

The backend never derives REST identity from client-supplied headers. The
only production identity source is a **signed gateway identity assertion**.

### Canonical request conventions (unchanged)

- `x-team-id` — tenant/workspace identifier (TeamId)
- `x-user-id` — user identifier (SlackUserId)
- `x-correlation-id` — optional request-correlation id (generated server-side
  when absent)

In production these headers are **not trusted on their own**. When the gateway
(forwarding) or a client supplies `x-user-id`/`x-team-id`, they must **match**
the signed assertion; the authenticated claims are authoritative. Any conflict
is rejected with `401`.

## Backend implementation (implemented — verified by tests)

Component: `backend/api/GatewayAssertionAuthenticator.ts`, wired through
`backend/api/identityConfig.ts` and `backend/api/identity.middleware.ts`.

The gateway injects a compact signed assertion header:

```
x-gateway-assertion: <base64url(JSON payload)>.<base64url(HMAC-SHA256(payloadSegment, secret))>
```

Payload claims (HS256, JWS-style compact serialization):

| Claim    | Required | Meaning                                                            |
|----------|----------|--------------------------------------------------------------------|
| `iss`    | yes      | Issuer — must equal `GATEWAY_ASSERTION_ISSUER`                      |
| `aud`    | yes      | Audience — must equal `GATEWAY_ASSERTION_AUDIENCE` (string or array)|
| `sub`    | yes      | Authenticated Slack user id — `^[UW][A-Z0-9]{2,31}$`                |
| `team_id`| yes      | Selected Slack team id — `^T[A-Z0-9]{2,31}$`                        |
| `teams`  | optional | Team ids the user is authorized for; `team_id` must be a member     |
| `iat`    | optional | Issued-at (seconds); rejected when in the future beyond skew        |
| `nbf`    | optional | Not-before (seconds); enforced with clock skew                      |
| `exp`    | yes      | Expiration (seconds); enforced with clock skew (default 30 s)       |
| `jti`    | optional | Assertion id — recommended for gateway-side replay tracking         |

The backend verifies, in order (all failures → `401`, fail closed):

1. **Cryptographic signature** — HMAC-SHA256 recomputed over the payload
   segment and compared with `timingSafeEqual`; unsupported `alg` values
   rejected. Raw assertion capped at 8 KB.
2. **Issuer** — exact match against configured expectation.
3. **Audience** — exact match (string or array containment).
4. **Validity period** — `exp` required; `nbf`/`iat` sanity with a bounded
   clock skew (`GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS`, default 30, max 300).
5. **Required claims and ID formats** — Slack-format `sub` and `team_id`
   (domain-confirmed formats; the generic 200-character/control-character
   bound is additionally enforced centrally on every resolved identity).
6. **Team authorization claim** — when `teams` is present, the selected team
   must be included (the gateway verifies user→team membership at the IdP
   before issuing).
7. **Forwarded-header consistency** — `x-user-id` / `x-team-id`, when present,
   must match `sub` / `team_id`.

Every identity returned by any authenticator is re-validated centrally
(non-empty, no control characters, ≤ 200 chars) before `req.identity` is
assigned. A missing assertion returns `401`; malformed or failed verification
returns `401`.

## Startup fail-closed behavior (implemented)

`createRestAuthenticatorFromEnv` (called during startup in `backend/index.ts`):

- **Production (`NODE_ENV=production`)** requires the authenticator to be
  fully configured. Missing or partial configuration aborts startup with a
  fatal error — the server never serves `/api` routes without a verified
  identity source.
- **Production never uses development header authentication**, even if
  `ALLOW_DEV_AUTH_HEADERS=true` is set (both the config guard and the
  middleware refuse it outside development/test).
- **Development/test** header authentication remains opt-in: leave the
  `GATEWAY_ASSERTION_*` variables unset and set `ALLOW_DEV_AUTH_HEADERS=true`.
- `identityMiddleware` (with the authenticator) is applied before
  `/api/incidents` and `/api/team`; `/healthz` remains public.

## Authorization is separate from identity

Identity resolution is **not** authorization. After identity is established:

- Team-level membership/roles resolve via `IMembershipResolver`
  (`DefaultMembershipResolver` today, pluggable for IdP-backed resolvers).
- Operation authorization (role checks, incident-level permissions) happens in
  `IncidentCoordinator` / `IncidentPermissions`.
- Tenant isolation is enforced by the coordinator (`ensureTeam`) and by
  team-scoped repository queries — a user authenticated for team A cannot read
  or mutate team B's incidents (covered by
  `backend/test/RestIdentitySecurityIntegration.test.ts` using the real
  coordinator).

## Secrets and configuration

| Variable | Purpose | Provisioning |
|---|---|---|
| `GATEWAY_ASSERTION_ISSUER` | expected `iss` | deployment config (secret manager / env injection) |
| `GATEWAY_ASSERTION_AUDIENCE` | expected `aud` | deployment config |
| `GATEWAY_ASSERTION_SECRET` | HMAC-SHA256 shared secret | **secret** — secure injection only; never committed |
| `GATEWAY_ASSERTION_HEADER` | optional header override (default `x-gateway-assertion`) | deployment config |
| `GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS` | optional skew tolerance (default 30) | deployment config |

## Key rotation and verification failure behavior

- **Rotation:** the assertion secret is a symmetric shared key. To rotate:
  deploy the new secret to the gateway first, then update the backend
  (`GATEWAY_ASSERTION_SECRET`) and restart. During the overlap window the
  backend accepts only one secret at a time, so keep the overlap short, or
  front the rotation with a gateway re-issue sweep (assertions are short-lived;
  the default 5-minute TTL bounds the blast radius of a stale key). For
  asymmetric rotation (gateway signs with a private key, backend pins the
  public key), extend the authenticator with a key-id (`kid`) claim and a key
  set from secure configuration — the verification pipeline is structured to
  accept that extension.
- **Verification failure behavior:** every failure mode (missing, malformed,
  bad signature, wrong issuer/audience, expired/not-yet-valid, malformed
  claims, unauthorized team, header conflict) results in an immediate `401`
  with a generic `unauthorized` body. No identity information, claim values,
  or failure reasons are returned to the client; the precise reason is logged
  server-side via the observability logger.
- **Backend unavailability of the secret** (misconfiguration) fails startup in
  production rather than starting unauthenticated.

## Remaining deployment dependency

**The gateway itself is NOT implemented or configured in this repository.**
The backend implements and tests its side of the contract, but production
deployment requires operating a gateway/proxy that:

1. **Authenticates the incoming user** (OIDC/OAuth2/SSO against the IdP) and
   resolves their team membership before issuing an assertion.
2. **Strips client-supplied identity headers** (`x-user-id`, `x-team-id`,
   `x-correlation-id` semantics aside, and any `x-gateway-assertion` received
   from the outside) from every request before processing.
3. **Injects the verified identity**: `x-gateway-assertion` signed with the
   shared `GATEWAY_ASSERTION_SECRET`, carrying `iss`, `aud`, `sub`, `team_id`
   (and optionally `teams`, `jti`), with a short `exp` (recommended ≤ 5 min).
4. **Blocks direct untrusted access to the backend** — network policy
   (private network / security groups / mTLS between gateway and backend) so
   only the gateway can reach `/api/*`. Without this, an attacker with network
   access to the backend could mint assertions if the secret leaked; with
   network isolation + secret confidentiality, header spoofing cannot bypass
   the gateway. Header validation alone does **not** prevent spoofing — the
   signature, the secret, and the network boundary together do.
5. **Provides secrets through secure configuration** (secret manager,
   runtime environment injection) — not committed files.
6. **Performs key rotation** per the procedure above and defines
   assertion TTL/replay handling (`jti` + short `exp`).

Until that gateway is deployed and configured, production REST identity
cannot be established — by design: with no authenticator configured, startup
fails in production and every `/api` request without a valid signed assertion
is rejected with `401`.
