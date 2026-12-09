# OAuth-backed Streamable HTTP MCP

Operator guide for hosted `@lightdash-tools/mcp` with a **server-held Lightdash OAuth application** (confidential client + dual-leg broker). Architecture: [ADR-0007](../adr/0007-mcp-http-transport-auth-modes-sdk-v2.md) as amended by [ADR-0026](../adr/0026-mcp-oauth-dual-leg-token-boundary.md), [ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md), and [ADR-0040](../adr/0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md). Protocol: [MCP Authorization 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Threat model: [mcp-oauth-threat-model.md](mcp-oauth-threat-model.md).

## Mental model

| Role                                   | Who                                                                                                   |
| :------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| Lightdash OAuth app (client id/secret) | **MCP server** env (downstream confidential client)                                                   |
| Redirect URI (one, shared)             | `{PUBLIC_URL}/oauth/callback`                                                                         |
| AS façade for MCP clients              | MCP host on `PUBLIC_URL` only (`/oauth/*`); every PRM names `PUBLIC_URL` as `authorization_servers`   |
| MCP access token                       | Broker-issued `ldmcp1.*` AEAD bearer; audience = exact enabled profile resource                       |
| MCP refresh token (optional)           | Broker-issued `ldmcpr1.*` handle. The Lightdash refresh token stays encrypted in the configured store |
| Downstream Lightdash credential        | Recovered server-side from the broker token only; never returned as the MCP client bearer             |
| Resource servers                       | Profile paths (`/semantic-layer/v1/mcp`, …)                                                           |
| MCP clients (Claude Code / Cursor)     | **URL only** — no client secret                                                                       |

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

| Capability                                                        | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :---------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-user delegated access to Lightdash                            | Supported                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Server-held confidential client + shared callback                 | Supported                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| PRM + broker AS metadata                                          | Supported                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| RFC 8707 MCP resource / audience binding                          | Supported — broker-issued `ldmcp1.*` bound to exact profile resource                                                                                                                                                                                                                                                                                                                                                                                             |
| Reject raw Lightdash bearers as MCP credentials                   | Supported                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Sticky `/oauth/*` (or single replica) during authorize→token      | Consent, pending authorizations and codes are in process memory. A single replica avoids cross-instance failures but not a restart mid-sign-in; session affinity is best effort ([ADR-0019](../adr/0019-mcp-stateless-protocol-core-without-redis-ephemeral-store.md)). Client registrations follow the store when refresh is on ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md)); otherwise they are in memory and lost on restart. |
| Stateless profile MCP requests after token issuance               | Supported — any replica sharing the OAuth client secret                                                                                                                                                                                                                                                                                                                                                                                                          |
| Optional refresh across access-token expiry                       | Supported when `LIGHTDASH_TOOLS_OAUTH_STORE` is `postgres` / `redis` / `firestore` ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md)). There is no storage-free refresh                                                                                                                                                                                                                                                                |
| Per-client consent UI before Lightdash redirect (confused deputy) | Supported — always shown; see [Consent and client policy](#consent-and-client-policy)                                                                                                                                                                                                                                                                                                                                                                            |
| Per-token MCP revocation store                                    | **Not implemented** — expiry / client-secret rotation / upstream revoke                                                                                                                                                                                                                                                                                                                                                                                          |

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
4. Run one broker replica: the sign-in handshake is in memory, and session affinity is best effort. A restart during sign-in still loses it; the user signs in again. Profile MCP paths may load-balance.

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

For a loopback redirect (`http://127.0.0.1`, `http://[::1]` or `http://localhost`) the port may vary, for managed and dynamic clients alike (RFC 8252 §7.3), so a native client can reuse its registration after restarting on a new port. Scheme, host, path and query must match.

Managed clients still see the page, labelled with the configured name as an administrator-registered client. A managed entry restricts which client id and redirect URIs may be used; it does **not** authenticate the application. A public client id is not a secret, and any local process can claim a loopback port or a custom scheme, so for those redirects the page warns that the local application cannot be verified. Dynamic clients are labelled unverified, and their self-declared names are not shown.

Each refresh grant records whether its client was managed or dynamic. Removing a managed client stops its grants from renewing, and turning dynamic registration off stops every dynamic client's grants, even while the other kind stays allowed.

The page needs cookies (`__Host-ldmcp-consent-*`, `__Host-ldmcp-auth-*`) and must be served over HTTPS at `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`. Approve and finish the Lightdash sign-in in the same browser. Every client redirect carries RFC 9207 `iss`.

Request bodies follow each protocol: `/oauth/token` and the consent POST accept only `application/x-www-form-urlencoded` (RFC 6749), and `/oauth/register` accepts only `application/json` (RFC 7591). Any other body is `400 invalid_request`. The broker grants no OAuth scopes. The authorization boundary is the MCP profile (its tool surface) plus Lightdash RBAC. A non-empty `scope` is refused with `invalid_scope` (RFC 6749 §3.3), metadata advertises `scopes_supported: []`, and tokens carry no scope. The code exchange ignores a `scope` parameter (RFC 6749 §3.2). Registration accepts only public clients: an explicit `token_endpoint_auth_method` other than `none`, `response_types` other than `["code"]`, or `grant_types` outside `authorization_code` and `refresh_token` is `400 invalid_client_metadata`; omitted fields get the server's values. On the Lightdash leg the broker sends its own S256 PKCE challenge, which security-strict Lightdash organizations require.

Redirect URIs are an allowlist: `https`, `http` on loopback only (`localhost`, `127.0.0.1`, `[::1]`), a reverse-domain private-use scheme such as `com.example.app:/cb` (RFC 8252 §7.1), and `cursor://` by name for Cursor. Everything else is refused, including `mailto:`, `tel:`, `javascript:` and non-loopback `http`. The consent page shows the exact redirect URI.

`code_challenge_method=S256` is required; an omitted method means `plain` (RFC 7636 §4.3) and is refused.

Authorization errors are answered locally until the client and its redirect URI are proven, so the broker never redirects to an unregistered URI. After that, errors (`invalid_scope`, `invalid_target`, `unsupported_response_type`, `access_denied`, …) are redirected to the client with `state` and `iss` (RFC 6749 §4.1.2.1).

## Optional refresh

Unset, the broker does not store refresh tokens. MCP clients sign in again when `ldmcp1.*` expires.

To keep a session across that expiry, set `LIGHTDASH_TOOLS_OAUTH_STORE`. The Lightdash OAuth client must include the `refresh_token` grant. The broker then returns an `ldmcpr1.*` refresh token. The resource server does not change: an expired access token is still HTTP 401, and the client refreshes at `/oauth/token`.

A store is required for refresh. Storage-free sealed refresh (ADR-0038) was removed: a refresh token with no server-side state cannot be revoked, so it does not meet RFC 9700 §4.14.2 replay protection ([ADR-0040](../adr/0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md)). `LIGHTDASH_TOOLS_OAUTH_STORE=sealed` now fails at startup.

Refresh fails closed. If the request to Lightdash provably never left (DNS failure, connection refused), the client gets `503 temporarily_unavailable` and keeps its refresh token. Any other failure, including a 5xx or a timeout after connecting, ends the session with `invalid_grant`, because Lightdash may already have rotated the upstream token. Refresh requests must send `client_id` and `resource`. Access tokens last at most `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS` (default `900`, range 60–3600).

### Store mode

The store keeps one row per refresh grant (one signed-in session). The row holds the encrypted Lightdash refresh credential, its generation number, the client and resource it was issued to, the absolute session end, and whether a refresh is in flight. Each refresh replaces the row in place with the next generation, so storage does not grow with refreshes.

![MCP refresh token states](mcp-oauth-refresh-states.svg)

Blue is a usable session, including after the access token expires. Yellow means the session cap has passed and the grant is still stored. Purple is a refresh in flight. Teal is the new handle after rotation. Pink means the session has ended and the user must sign in again. "Lightdash unreachable" means the request provably never left; "fails" covers 5xx, timeouts after connecting and malformed responses.

Outcomes of a refresh with the current handle:

| Situation                                                                                    | Response                                      | Grant afterwards                                                   |
| :------------------------------------------------------------------------------------------- | :-------------------------------------------- | :----------------------------------------------------------------- |
| Lightdash accepts the refresh                                                                | 200 with a new handle (next generation)       | Replaced with the rotated credential                               |
| Lightdash provably never received the request (DNS failure, connection refused)              | 503 `temporarily_unavailable`                 | Unchanged; the client keeps its handle                             |
| Lightdash rejects it, or returns 5xx, a malformed body, or a timeout after connecting        | 400 `invalid_grant`                           | Deleted, because Lightdash may already have rotated the credential |
| An earlier handle (a lower generation) is presented again                                    | 400 `invalid_grant`                           | Deleted: reuse ends the session                                    |
| `client_id` or `resource` does not match the grant                                           | 400 `invalid_grant`                           | Unchanged                                                          |
| The client is no longer allowed (managed client removed, or dynamic registration turned off) | 400 `invalid_grant`                           | Unchanged; it renews again if the client is allowed later          |
| Another refresh for the same grant is in flight                                              | 503 `temporarily_unavailable` (retry shortly) | Unchanged                                                          |
| The in-flight refresh outlived its 60 s lease (the broker crashed mid-refresh)               | 400 `invalid_grant` on the next attempt       | Deleted; sign in again                                             |
| The rotated credential could not be stored                                                   | 400 `invalid_grant`                           | Left in flight, then expires after the lease; sign in again        |
| The session cap has passed                                                                   | 400 `invalid_grant`                           | Deleted                                                            |
| The store is unreachable                                                                     | 503 `temporarily_unavailable`                 | Unchanged                                                          |

The `client_id` and `resource` checks run before the handle is used, so a request missing either is rejected without changing the grant. A mismatch does not end the session: an attacker holding a stolen handle but sending the wrong binding gets rejected, and the real client keeps its session.

A replayed authorization code is only rejected (`invalid_grant`); it does not revoke the session the first redemption started ([ADR-0037](../adr/0037-mcp-oauth-optional-refresh-with-pluggable-store.md)).

Expired grants leave the store on their own. Redis sets a key expiry equal to the session end. Postgres and Firestore drop at most 400 expired grants per new grant stored. Sweep failures are logged and do not block sign-in.

#### Upgrade: sign in again once

The refresh store layout and handle format changed. Existing `ldmcpr1.*` handles stop working, so every MCP client signs in again once after the deploy. The code does not touch old data. After the deploy, remove the old objects by hand:

- Postgres: `DROP TABLE IF EXISTS lightdash_tools_oauth_refresh;`
- Redis: delete the keys with the prefix `lightdash-tools:oauth-refresh:`.
- Firestore: delete the documents in the `oauth_refresh` collection (or your `LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_COLLECTION`). The new code writes to the same collection name, so old documents are never read by handle, but they are not removed by the sweep.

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

Startup fails for any other store value (including `sealed`), and if `postgres`, `redis`, or `firestore` is set without the key, the max session, or the matching connection setting. `LIGHTDASH_TOOLS_MCP_STORE` and `LIGHTDASH_TOOLS_MCP_REDIS_URL` stay rejected.

### Local Compose

`docker-compose.dev.yml` can start one store next to MCP. In `.env`, set `LIGHTDASH_TOOLS_OAUTH_STORE` and `COMPOSE_PROFILES` to the same name (`postgres`, `redis`, or `firestore`), plus the store key and `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`. `OAUTH_STORE_PASSWORD` defaults to `oauth` and must stay URL-safe.

```bash
docker compose -f docker-compose.dev.yml up --build
```

Compose sets the in-network Postgres and Redis URLs and `FIRESTORE_EMULATOR_HOST=firestore:8080`. The Firestore profile is the emulator, with project id `local-oauth` unless `.env` sets `LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_PROJECT`. Store ports are not published on the host. `up` with no profile leaves refresh off.

MCP waits until the selected store is healthy. A store kind whose profile is not running fails at startup.

The store key is separate from the Lightdash client secret. Postgres creates `lightdash_tools_oauth_grant` on startup. Firestore uses Application Default Credentials. A crash after Lightdash accepts a refresh and before the rotated credential is stored leaves the grant in flight; after the 60 s lease the user signs in again.

Do not log `ldmcpr1.*` values or the store key. Reuse of a refresh handle ends that session.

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

## Private networks

There is one origin for both the OAuth issuer and the MCP resources: `LIGHTDASH_TOOLS_MCP_PUBLIC_URL` (RFC 8414 §3.3, RFC 9207). Clients inside a VPC must reach that same hostname. Two no-code options:

- **Split-horizon DNS:** inside the VPC, resolve the public hostname to an internal HTTPS load balancer in front of the same service, with the same certificate name.
- **Cloud Run internal ingress:** with ingress `internal` (or `internal-and-cloud-load-balancing`), VPC clients call the same `run.app` or custom-domain URL through Private Google Access or an internal load balancer.

The browser that approves consent and signs in to Lightdash must also reach `PUBLIC_URL`. `LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS` was removed (ADR-0040) and now fails startup.

## Release smoke test

Mocked protocol tests do not prove that real clients work. Before a release, run this against your Lightdash organization (upstream PKCE is exercised on every sign-in), with refresh enabled (`LIGHTDASH_TOOLS_OAUTH_STORE` set) and a short `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS` (for example `60`) so refresh happens during the test. Record pass or fail for Claude Code, Cursor and Codex:

| Step                   | Pass when                                                                                                       |
| :--------------------- | :-------------------------------------------------------------------------------------------------------------- |
| URL-only configuration | The client config holds only the MCP URL; the client discovers the broker from metadata.                        |
| Dynamic registration   | `/oauth/register` returns 201 (no `invalid_client_metadata`).                                                   |
| Consent and login      | The broker consent page appears, then Lightdash login, then the client reports connected.                       |
| Tool call              | A read-only tool (for example `list_projects`) returns data.                                                    |
| Automatic refresh      | After the access token expires, a tool call succeeds without a browser prompt.                                  |
| Re-auth after expiry   | After the session cap, or after revoking the Lightdash grant, the client prompts to sign in again and succeeds. |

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
| `LIGHTDASH_TOOLS_OAUTH_CLIENT_ID`     | Server-held Lightdash app client id                                       |
| `LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET` | Server-held Lightdash app client secret (also derives MCP token AEAD key) |
| `LIGHTDASH_TOOLS_MCP_SHARED_KEY`      | Secondary shared-key gateway                                              |
| `LIGHTDASH_API_KEY`                   | Stdio / shared-key / local none upstream PAT                              |
| `LIGHTDASH_TOOLS_MCP_ALLOWED_ORIGINS` | Optional CORS allowlist                                                   |
| `LIGHTDASH_TOOLS_AUDIT_LOG`           | Optional file path (CLI/local); unset → stderr JSON audit                 |
| `LIGHTDASH_TOOLS_MCP_HTTP_PORT`       | Default `3100`; if unset, platform `PORT` (e.g. Cloud Run), else `3100`   |
| `LIGHTDASH_TOOLS_MCP_PROFILES`        | Optional HTTP mount allowlist (comma-separated profile ids; unset = all)  |

OAuth policy and refresh variables (`LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION`, `LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE`, `LIGHTDASH_TOOLS_OAUTH_STORE`, `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS`, `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`) are described in [Consent and client policy](#consent-and-client-policy) and [Optional refresh](#optional-refresh).

**Rejected at startup** (removed): `LIGHTDASH_TOOLS_MCP_AUTH_MODE`, `EXPERIMENTAL_IDENTITY_OAUTH`, `DANGEROUSLY_*`, `ALLOW_INSECURE_PUBLIC_URL`, `LIGHTDASH_TOOLS_MCP_INSECURE_DEV`, `LIGHTDASH_TOOLS_MCP_PATH`.

CLI-only (ignored for MCP auth): `LIGHTDASH_TOOLS_SAFETY_MODE`, `DRY_RUN`. Shared with MCP: `LIGHTDASH_TOOLS_ALLOWED_PROJECT_UUIDS`. HTTP-only: `LIGHTDASH_TOOLS_MCP_PROFILES` (stdio still uses `--profile`).

## Broker routes

| Path                                      | Purpose                                                                      |
| :---------------------------------------- | :--------------------------------------------------------------------------- |
| `/oauth/authorize`                        | GET: validate and show the consent page. POST: approve/deny                  |
| `/oauth/callback`                         | Lightdash redirect; exchange code with client secret                         |
| `/oauth/token`                            | PKCE + same `resource`; mint `ldmcp1.*` MCP access token                     |
| `/oauth/register`                         | Thin DCR stub (public client); 404 when dynamic registration is off          |
| `/.well-known/oauth-authorization-server` | Broker AS metadata; issuer and every endpoint on `PUBLIC_URL`                |
| `/.well-known/oauth-protected-resource`   | PRM (`resource` and `authorization_servers` are always on `PUBLIC_URL`)      |
| `/health/live`, `/health/ready`           | Unauthenticated process probes (not OAuth; see [cloud-run.md](cloud-run.md)) |

## Related

- [ADR-0026 — dual-leg MCP OAuth token boundary](../adr/0026-mcp-oauth-dual-leg-token-boundary.md)
- [cursor-claude.md](cursor-claude.md)
- [cloud-run.md](cloud-run.md)
- [mcp-oauth-threat-model.md](mcp-oauth-threat-model.md)
- [secrets.md](secrets.md)
