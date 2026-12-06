# OAuth-backed Streamable HTTP MCP

Operator guide for hosted `@lightdash-tools/mcp` with a **server-held Lightdash OAuth application** (confidential client + dual-leg broker). Architecture: [ADR-0007](../adr/0007-mcp-http-transport-auth-modes-sdk-v2.md) as amended by [ADR-0026](../adr/0026-mcp-oauth-dual-leg-token-boundary.md), [ADR-0027](../adr/0027-mcp-oauth-extra-invoke-origins.md), [ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md), and [ADR-0040](../adr/0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md). Protocol: [MCP Authorization 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Threat model: [mcp-oauth-threat-model.md](mcp-oauth-threat-model.md).

## Mental model

| Role                                   | Who                                                                                                              |
| :------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| Lightdash OAuth app (client id/secret) | **MCP server** env (downstream confidential client)                                                              |
| Redirect URI (one, shared)             | `{PUBLIC_URL}/oauth/callback`                                                                                    |
| AS façade for MCP clients              | MCP host (`/oauth/*`, PRM `authorization_servers` = `PUBLIC_URL`, or an extra invoke origin when `Host` matches) |
| MCP access token                       | Broker-issued `ldmcp1.*` AEAD bearer; audience = exact enabled profile resource                                  |
| MCP refresh token (optional)           | Broker-issued `ldmcpr1.*` handle. The Lightdash refresh token stays encrypted in the configured store            |
| Downstream Lightdash credential        | Recovered server-side from the broker token only; never returned as the MCP client bearer                        |
| Resource servers                       | Profile paths (`/semantic-layer/v1/mcp`, …)                                                                      |
| MCP clients (Claude Code / Cursor)     | **URL only** — no client secret                                                                                  |

Auth mode is **inferred** from credentials (no `LIGHTDASH_TOOLS_MCP_AUTH_MODE`).

```text
MCP client
    |
    | broker-issued MCP token (audience = exact profile resource)
    v
lightdash-tools MCP server
    |
    | decrypt + validate broker token
    | recover delegated Lightdash credential
    v
Lightdash API
```

## Limitations (honest)

| Capability                                                        | Status                                                                                                                                                                                                                                                                                                                                                                |
| :---------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-user delegated access to Lightdash                            | Supported                                                                                                                                                                                                                                                                                                                                                             |
| Server-held confidential client + shared callback                 | Supported                                                                                                                                                                                                                                                                                                                                                             |
| PRM + broker AS metadata                                          | Supported                                                                                                                                                                                                                                                                                                                                                             |
| RFC 8707 MCP resource / audience binding                          | Supported — broker-issued `ldmcp1.*` bound to exact profile resource                                                                                                                                                                                                                                                                                                  |
| Reject raw Lightdash bearers as MCP credentials                   | Supported                                                                                                                                                                                                                                                                                                                                                             |
| Sticky `/oauth/*` (or single replica) during authorize→token      | Required for pending authorizations and authorization codes ([ADR-0019](../adr/0019-mcp-stateless-protocol-core-without-redis-ephemeral-store.md)). Client registrations follow the store ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md)) or the sealed client id ([ADR-0038](../adr/0038-mcp-oauth-sealed-refresh-without-a-store.md)). |
| Stateless profile MCP requests after token issuance               | Supported — any replica sharing the OAuth client secret                                                                                                                                                                                                                                                                                                               |
| Optional refresh across access-token expiry                       | Supported when `LIGHTDASH_TOOLS_OAUTH_STORE` is `sealed` ([ADR-0038](../adr/0038-mcp-oauth-sealed-refresh-without-a-store.md)) or `postgres` / `redis` / `firestore` ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md))                                                                                                                     |
| Per-client consent UI before Lightdash redirect (confused deputy) | Supported — on by default; see [Consent and client policy](#consent-and-client-policy)                                                                                                                                                                                                                                                                                |
| Per-token MCP revocation store                                    | **Not implemented** — expiry / client-secret rotation / upstream revoke                                                                                                                                                                                                                                                                                               |

Authorization in practice: Lightdash RBAC + profile `tools` mounts (ADR-0006 / ADR-0022) + optional `X-Lightdash-Project` pin and/or `LIGHTDASH_TOOLS_ALLOWED_PROJECT_UUIDS` ([ADR-0008](../adr/0008-mcp-request-scope-and-hardening.md)).

### Breaking change

Deployments that previously accepted a raw Lightdash access token as the MCP `Authorization: Bearer` value will reject those tokens after upgrade. Existing MCP clients must complete the OAuth flow again so they receive a broker-issued `ldmcp1.*` token.

## Primary: hosted OAuth

```bash
export LIGHTDASH_URL="https://app.lightdash.cloud"
export LIGHTDASH_TOOLS_MCP_PUBLIC_URL="https://lightdash-mcp.example.com"
export LIGHTDASH_TOOLS_OAUTH_CLIENT_ID="..."
export LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET="..."

npx @lightdash-tools/mcp http
```

1. Create a Lightdash OAuth application.
2. Register redirect URI exactly: `https://lightdash-mcp.example.com/oauth/callback`.
3. Put client id/secret on the **MCP server** (Secret Manager / platform env), never in client `mcp.json`.
4. For multi-replica hosting: sticky-route `/oauth/*` (or run one broker replica); profile MCP paths may load-balance.

## Consent and client policy

By default anyone can register a client (DCR). The broker always shows its own approval page before it redirects to Lightdash. Lightdash's consent screen names this server's static OAuth app, not the MCP client that will get the token, so without the broker page an attacker could register a client and send a signed-in user a link that silently hands them a code (confused deputy). The page is not an extra login: users approve once, then sign in to Lightdash as usual. Details: [ADR-0040](../adr/0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md).

| Variable                                     | Default | Meaning                                                                                      |
| :------------------------------------------- | :------ | :------------------------------------------------------------------------------------------- |
| `LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION` | `true`  | `false` turns off `/oauth/register` (404) and removes `registration_endpoint` from metadata. |
| `LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE` | unset   | JSON file of operator-registered public clients. Required when dynamic registration is off.  |

To allow only clients you trust, register them and close registration:

```json
{
  "clients": [
    {
      "client_id": "claude-code",
      "client_name": "Claude Code",
      "redirect_uris": ["http://127.0.0.1:33418/callback"]
    }
  ]
}
```

```bash
export LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE="/etc/lightdash-mcp/clients.json"
export LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION="false"
```

For a managed `http://127.0.0.1` or `http://[::1]` redirect the port may vary (RFC 8252 §7.3); scheme, host, path and query must match. `localhost` must match exactly. Managed clients still see the page, with the operator-verified name. Dynamic clients are labelled unverified, and their self-declared names are not shown.

The page needs cookies (`__Host-ldmcp-consent-*`, `__Host-ldmcp-auth-*`) and must be served over HTTPS at `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`. Approve and finish the Lightdash sign-in in the same browser. Every client redirect carries RFC 9207 `iss`.

Request bodies follow each protocol: `/oauth/token` and the consent POST accept only `application/x-www-form-urlencoded` (RFC 6749), and `/oauth/register` accepts only `application/json` (RFC 7591). Any other body is `400 invalid_request`. The broker grants no OAuth scopes: a client's `scope` parameter is ignored, and tokens and token responses carry no `scope`. Authorization is Lightdash RBAC plus the profile tool surface. Custom-scheme redirect URIs such as `cursor://` are accepted for native apps (RFC 8252 §7.1); `javascript:`, `data:`, `vbscript:`, `file:` and `blob:` are refused, and the consent page shows the exact redirect URI.

## Optional refresh

Unset, the broker does not store refresh tokens. MCP clients sign in again when `ldmcp1.*` expires.

To keep a session across that expiry, set `LIGHTDASH_TOOLS_OAUTH_STORE`. The Lightdash OAuth client must include the `refresh_token` grant. The broker then returns an `ldmcpr1.*` refresh token. The resource server does not change: an expired access token is still HTTP 401, and the client refreshes at `/oauth/token`.

### Sealed mode

No database. The Lightdash refresh token is sealed into the MCP refresh token with a key derived from `LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET`. Dynamic client ids (`ldmcpc1.*`) survive a process restart. Pending authorizations and authorization codes stay in memory, so keep one instance or sticky `/oauth/*`.

```bash
export LIGHTDASH_TOOLS_OAUTH_STORE="sealed"
export LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED="true" # required: sealed mode is experimental
export LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS="604800" # required; at most 7 days in sealed mode
```

A rotated sealed token is not single-use on this server, and `invalid_grant` does not revoke it: a sealed token has no server-side state to revoke. A refresh with the wrong `client_id` or `resource` is refused, and the same token still works for its own client. Lightdash rejects a reused upstream refresh token. For a plain OAuth client that rejection does not revoke the rotated token, so a stolen copy can keep the session until the cap. Use a short cap unless you have confirmed family revocation. Rotating the OAuth client secret ends sealed sessions. Details: [ADR-0038](../adr/0038-mcp-oauth-sealed-refresh-without-a-store.md).

Refresh fails closed. If the request to Lightdash provably never left (DNS failure, connection refused), the client gets `503 temporarily_unavailable` and keeps its refresh token. Any other failure, including a 5xx or a timeout after connecting, ends the session with `invalid_grant`, because Lightdash may already have rotated the upstream token. Refresh requests must send `client_id` and `resource`. Access tokens last at most `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS` (default `900`, range 60–3600).

### Store mode

One family, one rotation:

![MCP refresh token states](mcp-oauth-refresh-states.svg)

Blue is a usable session, including after the access token expires. Yellow means the absolute session cap has passed and the handle is still stored. Purple is a refresh in flight. Teal is the one new handle after Lightdash rotates. Pink means stop: the handle was deleted, or the family was revoked.

A store outage leaves the client signed in, so it is not a separate arrow. Presenting the same handle again, presenting it with the wrong `client_id` or `resource`, or refreshing after the session cap revokes the family. A request missing `client_id` or `resource` is rejected before the handle is touched. A stored row that does not authenticate is deleted and does not revoke anyone else's family. A crash, an upstream rejection, or a failed store of the rotated token deletes the held handle and requires a new sign-in. Lightdash being down releases the handle.

Postgres, Redis, or Firestore keep single-use handles. Replaying a consumed handle revokes that MCP family. A replayed authorization code is only rejected (`invalid_grant`); it does not revoke the session the first redemption started ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md)).

```bash
export LIGHTDASH_TOOLS_OAUTH_STORE="firestore" # postgres | redis | firestore
export LIGHTDASH_TOOLS_OAUTH_STORE_KEY="$(openssl rand -base64 32)"
export LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS="2592000" # required; at most 90 days

# One connection setting, matching the store:
export LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_PROJECT="my-gcp-project"
# export LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_COLLECTION="oauth_refresh" # optional
# export LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL="postgres://..."
# export LIGHTDASH_TOOLS_OAUTH_STORE_REDIS_URL="redis://..."
```

Startup fails if `sealed` is set without `LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED=true` or the max session (at most 7 days), and if `postgres`, `redis`, or `firestore` is set without the key, the max session, or the matching connection setting. `LIGHTDASH_TOOLS_MCP_STORE` and `LIGHTDASH_TOOLS_MCP_REDIS_URL` stay rejected.

### Local Compose

`docker-compose.dev.yml` can start one store next to MCP. In `.env`, set `LIGHTDASH_TOOLS_OAUTH_STORE` and `COMPOSE_PROFILES` to the same name (`postgres`, `redis`, or `firestore`), plus the store key and `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`. `OAUTH_STORE_PASSWORD` defaults to `oauth` and must stay URL-safe.

```bash
docker compose -f docker-compose.dev.yml up --build
```

Compose sets the in-network Postgres and Redis URLs and `FIRESTORE_EMULATOR_HOST=firestore:8080`. The Firestore profile is the emulator, with project id `local-oauth` unless `.env` sets `LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_PROJECT`. Store ports are not published on the host. `up` with no profile leaves refresh off.

MCP waits until the selected store is healthy. A store kind whose profile is not running fails at startup.

The store key is separate from the Lightdash client secret. Postgres creates `lightdash_tools_oauth_refresh` on startup. Firestore uses Application Default Credentials. A crash after Lightdash accepts a refresh and before the new handle is stored requires a new sign-in.

Do not log `ldmcpr1.*` values or the store key. Reuse of a refresh handle revokes that session's family.

Verify:

```bash
curl -fsS "https://lightdash-mcp.example.com/health/live"
# {"status":"ok"} — unauthenticated process probe (not OAuth)

curl -s "https://lightdash-mcp.example.com/.well-known/oauth-protected-resource" | jq .
# authorization_servers: ["https://lightdash-mcp.example.com"]

curl -s "https://lightdash-mcp.example.com/.well-known/oauth-authorization-server" | jq .
# authorization_endpoint / token_endpoint / registration_endpoint under /oauth/*
```

MCP endpoint: `POST/GET/DELETE /semantic-layer/v1/mcp`.

## Extra invoke origins (private load balancer / internal DNS)

Optional. Use when VPC clients reach the same process on a **different** origin than `PUBLIC_URL` (internal HTTP LB, private DNS, Kubernetes Service) and must not fetch public well-known through a WAF.

Do **not** point `LIGHTDASH_TOOLS_MCP_PUBLIC_URL` at the extra origin. Prefer same-hostname private TLS when you can; this env covers extra hostnames, including cleartext HTTP.

```bash
export LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS="http://mcp.ilb.internal"
```

Comma-separated absolute `http(s)` origins, no path. Invalid values fail OAuth startup. Matching is the full origin (scheme + host + port), not hostname alone. Scheme comes from `X-Forwarded-Proto` (first value), else TLS, else `http` — set the env origin to the scheme clients use, and make sure the proxy forwards that proto.

On a matching `Host`:

- PRM `resource` / `authorization_servers` and AS `token_endpoint` / `registration_endpoint` use the extra origin
- AS `issuer`, `/oauth/authorize`, and `/oauth/callback` stay on `PUBLIC_URL`
- Broker tokens are bound to `{invokeOrigin}{profilePath}`

Client contract for those origins:

- Server URL = extra origin + profile path (for example `http://mcp.ilb.internal/semantic-layer/v1/mcp`)
- Resource URL **empty** (the server URL becomes RFC 8707 `resource`). A public Resource URL causes mismatch
- Enable DCR if the client requires `/oauth/register`

`@modelcontextprotocol/client` **v2** will reject HTTP invoke origins (`IssuerMismatchError`, `InsecureTokenEndpointError`). Point that SDK at public HTTPS. Do not serve extra-origin Hostnames on the public VIP.

## Secondary: PAT / local

| Use                        | Env                                       |
| :------------------------- | :---------------------------------------- |
| Stdio                      | `LIGHTDASH_URL` + `LIGHTDASH_API_KEY`     |
| Shared-key HTTP gateway    | + `LIGHTDASH_TOOLS_MCP_SHARED_KEY`        |
| Local unauthenticated HTTP | `NODE_ENV=development` (not `production`) |

Compose local profile uses `NODE_ENV=development` + credentials from `.env` (see `docker-compose.dev.yml`). For hosted OAuth against Cursor, expose port `3100` with Cloudflare Tunnel and set `LIGHTDASH_TOOLS_MCP_PUBLIC_URL` to the `*.trycloudflare.com` URL — see [cursor-claude.md](cursor-claude.md). Do not use free ngrok for that path.

## Client config (Claude Code / Cursor)

URL only:

```json
{
  "mcpServers": {
    "lightdash": {
      "url": "https://lightdash-mcp.example.com/semantic-layer/v1/mcp"
    }
  }
}
```

Do **not** put `LIGHTDASH_TOOLS_OAUTH_CLIENT_*` in the client. See [cursor-claude.md](cursor-claude.md).

After deploying the dual-leg broker, re-run the client OAuth login so cached raw Lightdash tokens are replaced with `ldmcp1.*` broker tokens.

## Environment reference

| Variable                              | Role                                                                      |
| :------------------------------------ | :------------------------------------------------------------------------ |
| `LIGHTDASH_URL`                       | Lightdash instance                                                        |
| `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`      | Public base URL (required for OAuth)                                      |
| `LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS`  | Optional extra invoke origins (comma-separated; host-aware PRM/token/DCR) |
| `LIGHTDASH_TOOLS_OAUTH_CLIENT_ID`     | Server-held Lightdash app client id                                       |
| `LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET` | Server-held Lightdash app client secret (also derives MCP token AEAD key) |
| `LIGHTDASH_TOOLS_MCP_SHARED_KEY`      | Secondary shared-key gateway                                              |
| `LIGHTDASH_API_KEY`                   | Stdio / shared-key / local none upstream PAT                              |
| `LIGHTDASH_TOOLS_MCP_ALLOWED_ORIGINS` | Optional CORS allowlist                                                   |
| `LIGHTDASH_TOOLS_AUDIT_LOG`           | Optional file path (CLI/local); unset → stderr JSON audit                 |
| `LIGHTDASH_TOOLS_MCP_HTTP_PORT`       | Default `3100`; if unset, platform `PORT` (e.g. Cloud Run), else `3100`   |
| `LIGHTDASH_TOOLS_MCP_PROFILES`        | Optional HTTP mount allowlist (comma-separated profile ids; unset = all)  |

OAuth policy and refresh variables (`LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION`, `LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE`, `LIGHTDASH_TOOLS_OAUTH_STORE`, `LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED`, `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS`, `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`) are described in [Consent and client policy](#consent-and-client-policy) and [Optional refresh](#optional-refresh).

**Rejected at startup** (removed): `LIGHTDASH_TOOLS_MCP_AUTH_MODE`, `EXPERIMENTAL_IDENTITY_OAUTH`, `DANGEROUSLY_*`, `ALLOW_INSECURE_PUBLIC_URL`, `LIGHTDASH_TOOLS_MCP_INSECURE_DEV`, `LIGHTDASH_TOOLS_MCP_PATH`.

CLI-only (ignored for MCP auth): `LIGHTDASH_TOOLS_SAFETY_MODE`, `DRY_RUN`. Shared with MCP: `LIGHTDASH_TOOLS_ALLOWED_PROJECT_UUIDS`. HTTP-only: `LIGHTDASH_TOOLS_MCP_PROFILES` (stdio still uses `--profile`).

## Broker routes

| Path                                      | Purpose                                                                                                    |
| :---------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `/oauth/authorize`                        | GET: validate and show the consent page. POST: approve/deny                                                |
| `/oauth/callback`                         | Lightdash redirect; exchange code with client secret                                                       |
| `/oauth/token`                            | PKCE + same `resource`; mint `ldmcp1.*` MCP access token                                                   |
| `/oauth/register`                         | Thin DCR stub (public client); 404 when dynamic registration is off                                        |
| `/.well-known/oauth-authorization-server` | Broker AS metadata (token/DCR URLs follow `Host` when it matches `INVOKE_ORIGINS`)                         |
| `/.well-known/oauth-protected-resource`   | PRM (`authorization_servers` = request origin when Host matches an extra invoke origin; else `PUBLIC_URL`) |
| `/health/live`, `/health/ready`           | Unauthenticated process probes (not OAuth; see [cloud-run.md](cloud-run.md))                               |

## Related

- [ADR-0026 — dual-leg MCP OAuth token boundary](../adr/0026-mcp-oauth-dual-leg-token-boundary.md)
- [ADR-0027 — extra invoke origins](../adr/0027-mcp-oauth-extra-invoke-origins.md)
- [cursor-claude.md](cursor-claude.md)
- [cloud-run.md](cloud-run.md)
- [mcp-oauth-threat-model.md](mcp-oauth-threat-model.md)
- [secrets.md](secrets.md)
