# 38. MCP OAuth sealed refresh without a store

Date: 2026-12-02

## Status

Superseded by [40. MCP OAuth broker consent policy and fail-closed refresh](0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md): sealed mode is removed (decision 9).

Amended by [40. MCP OAuth broker consent policy and fail-closed refresh](0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md): sealed mode now also requires `LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED=true` and a cap of at most 7 days, and only a request that provably never reached Lightdash is retryable (decision 3).

Adds a store-free mode beside [37. MCP OAuth optional refresh with pluggable server-side store](0037-mcp-oauth-optional-refresh-with-pluggable-store.md). Supersedes that ADR's claim that refresh reuse always revokes a family, for this mode only.

## Context

Cloud Run restarts and scale-to-zero drop the in-memory dynamic client map, so MCP clients see `invalid_client` until they register again. ADR-0037 keeps refresh tokens and client registrations in Postgres, Redis, or Firestore. Operators who do not want another database still need sessions to survive a restart.

Lightdash refresh reuse does not match the threat-model sentence that a replayed refresh revokes the family:

- `OAuth2Model.revokeRefreshFamily` returns immediately when `familyUuid` is null.
- Plain authorization-code tokens are saved with `familyUuid: null`. Agent-connection grants are the path that sets a family.
- `getRefreshToken` revokes a family only when strict handling is on, `revoked_at` is set, and `familyUuid` is not null.
- The rotation grace defaults to 60 seconds (`AUTH_OAUTH_SERVER_REFRESH_TOKEN_ROTATION_GRACE`).

A reused plain refresh token is rejected. The rotated token keeps working. This was read from current Lightdash `packages/backend/src/models/OAuth2Model.ts`. A live exchange against the Ubie organization was not run: it needs an interactive user login and the confidential client secret. The Terraform `lightdash_oauth_application` resources for the MCP apps do not set `grants`. Confirm each app includes `refresh_token` before relying on refresh. ADR-0037 already notes that Lightdash issues a refresh token only when the client grants list allows it.

The MCP store in ADR-0037 still revokes its own family on reuse. Sealed mode has no row to revoke.

## Decision

1. **Opt-in sealed mode.** `LIGHTDASH_TOOLS_OAUTH_STORE=sealed`. `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS` stays required. No store key and no connection URL. Postgres, Redis, and Firestore stay available.
2. **Refresh token.** `ldmcpr1.<iv>.<ciphertext>.<tag>` holds the Lightdash refresh token, client id, resource, scope, and `firstIssuedAt`. AES-256-GCM. The key is `HMAC(clientSecret, "lightdash-tools:oauth-refresh-sealed:v1")`, the same distribution as `ldmcp1.*`. A wrong client, resource, scope, or session start fails the tag because those fields are inside the authenticated payload. The purpose-string AAD keeps the blob distinct from access tokens and client ids.
3. **Rotation.** `/oauth/token` with `grant_type=refresh_token` unseals, checks the absolute cap, refreshes at Lightdash, and returns a new sealed token with the same `firstIssuedAt`. A Lightdash rejection is `invalid_grant`. A retryable upstream failure is `temporarily_unavailable` and the client keeps its token. There is no local single-use mark.
4. **Cap.** Past `firstIssuedAt + LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`, the broker returns `invalid_grant` and does not call Lightdash. Where reuse does not revoke the upstream family, keep this cap short. Start at 7 days (`604800`) until a live check shows family revocation.
5. **Client ids.** `ldmcpc1.<iv>.<ciphertext>.<tag>` holds the redirect URIs and `createdAt`. No TTL. PKCE and the exact redirect URI still gate the code. A restarted process opens the id with the client secret. Sealed mode does not open the client directory.
6. **What stays in memory.** Pending authorizations and authorization codes stay process-local (ADR-0019). Sealed mode does not remove the one-instance or sticky `/oauth/*` requirement for that handshake.
7. **Kill switch.** Rotating `LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET` ends sealed refresh tokens, sealed client ids, and `ldmcp1.*` access tokens together.

## Consequences

- Positive: a restart or scale-to-zero keeps the session and the dynamic client id. No database, no extra secret.
- Negative: a stolen sealed refresh token can keep refreshing until the absolute cap if the attacker wins the race and Lightdash does not revoke the family. There is no per-family logout short of rotating the client secret or waiting for the cap. The upstream refresh token leaves the server, encrypted, inside the client-held blob.

## References

- [Lightdash OAuth model](https://github.com/lightdash/lightdash/blob/main/packages/backend/src/models/OAuth2Model.ts)
- [Lightdash revocation contract](https://github.com/lightdash/lightdash/blob/main/docs/agent-identity/revocation.md)
- [37. MCP OAuth optional refresh with pluggable server-side store](0037-mcp-oauth-optional-refresh-with-pluggable-store.md)
