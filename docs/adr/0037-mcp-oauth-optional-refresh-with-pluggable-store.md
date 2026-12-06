# 37. MCP OAuth optional refresh with pluggable server-side store

Date: 2026-12-01

## Status

Proposed

[ADR-0040](0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md) replaces the retry rule: an upstream refresh outcome that is not provably undelivered revokes the family. It also caps the session at 90 days and requires `client_id` and `resource` on refresh.

[ADR-0040](0040-mcp-oauth-broker-consent-policy-and-fail-closed-refresh.md) removes the sealed mode again; a store is the only refresh mode. [ADR-0038](0038-mcp-oauth-sealed-refresh-without-a-store.md) added a store-free sealed mode and corrects the reuse claim below. Lightdash revokes a refresh family on reuse for agent-connection grants. A plain OAuth refresh token is stored with `family_uuid` null, so reuse rejects that token and leaves the rotated token alive. The MCP store in this ADR still revokes its own family. Sealed mode does not.

Supersedes the refresh-storage parts of [19. MCP stateless protocol core without Redis ephemeral store](0019-mcp-stateless-protocol-core-without-redis-ephemeral-store.md) and the "not persisted" rule in [26. MCP OAuth uses a dual-leg, resource-bound token boundary](0026-mcp-oauth-dual-leg-token-boundary.md).

## Context

- Lightdash issues a `refresh_token` on the authorization-code grant. Refresh tokens are single-use and rotate on every refresh. Reuse of a consumed token revokes the family. Defaults: access token 1 hour, refresh token 2 weeks, both operator-configurable.
- The refresh window slides on each rotation. Confirmed on Lightdash's pinned `@node-oauth/oauth2-server` 5.3.0: `getRefreshTokenExpiresAt` returns `now + refreshTokenLifetime` from `saveToken` on every refresh.
- Refresh needs server-side state to detect reuse. A sealed refresh token inside the `ldmcp1.*` bearer cannot detect a replayed token.
- The resource server only decrypts `ldmcp1.*` and does not read a store. The MCP access token's `exp` is the upstream access-token lifetime (default 1 hour). Continuity therefore needs a broker-issued refresh token that the MCP client presents to `/oauth/token`.
- Multi-cloud operators need to choose their own storage backend.
- ADR-0019 keeps pending authorizations and authorization codes in memory, so sticky routing still applies to the authorize-to-token dance. Dynamic client registrations follow this store when it is on.

## Decision

1. **Opt-in.** `LIGHTDASH_TOOLS_OAUTH_STORE=postgres|redis|firestore`. Unset keeps today's behavior: no refresh, re-auth on expiry. Obsolete `LIGHTDASH_TOOLS_MCP_STORE` still fails closed.
2. **Store interface.** `put`, `consume` (atomic single-use: returns the record, `reused`, or `missing`), `release` (undo a consume when the upstream call did not complete), `revokeFamily`, `delete`. Keys are a digest of the MCP-side handle. Values are the upstream refresh token encrypted with AES-256-GCM. The authentication tag binds the handle, family id, client id, resource, scope, and first-issued time. The broker revokes a family only after that tag verifies, so a writer who does not have the store key cannot point a forged row at another family. We keep the raw upstream token because we must send it to Lightdash, unlike Lightdash, which stores only digests as the issuer.
3. **Backends ship together.** Postgres, Redis, and Firestore adapters land in the first release. Each must pass one shared conformance suite that covers atomic single-use consume and concurrent refresh.
4. **Encryption key.** `LIGHTDASH_TOOLS_OAUTH_STORE_KEY` is a dedicated 32-byte secret, separate from the Lightdash client secret. Rotation procedure is required before release.
5. **Absolute lifetime (operator-set, no default).** `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS` is required whenever the store is enabled. Startup fails if it is unset. `firstIssuedAt` is preserved across rotations. Once `now > firstIssuedAt + max`, the server revokes the family and the token endpoint returns `invalid_grant`.
6. **MCP refresh token.** The resource server stays stateless and does not refresh. When the store is enabled, `/oauth/token` for `authorization_code` returns an opaque `ldmcpr1.<handle>` refresh token along with `ldmcp1.*`. The handle's digest is the store key. The stored value is the encrypted Lightdash refresh token. When `ldmcp1.*` expires, the resource server still returns 401. The MCP client then calls `/oauth/token` with `grant_type=refresh_token`. The broker consumes the handle, refreshes at Lightdash, stores the rotated Lightdash refresh token under a new handle, and mints a new `ldmcp1.*` plus a new `ldmcpr1.*`. Access-token expiry comes from the Lightdash response, capped by the absolute session end. Metadata advertises `refresh_token` only when the store is enabled.
7. **Failure modes.**
   - Reuse of a consumed handle: after the stored ciphertext authenticates, revoke the family, log a warning, return `invalid_grant`. A row that does not authenticate is deleted and does not revoke a family.
   - Missing handle, or Lightdash rejects the refresh: return `invalid_grant`. A rejected upstream refresh deletes that record.
   - Absolute lifetime exceeded: revoke the family, return `invalid_grant`.
   - Store or Lightdash unavailable before the upstream refresh is accepted: return `temporarily_unavailable` and keep the record (`release` undoes a consume that did not finish).
   - Process crash after consume and before the rotated token is stored: the Lightdash refresh token may already have rotated. The user signs in again. This window is accepted.
8. **Replicas.** Refresh works across replicas through the store. Pending authorizations and authorization codes stay in-memory and sticky, as in ADR-0019. Profile MCP requests stay stateless.
9. **Dynamic client registrations.** When the store is on, `/oauth/register` writes the client id, redirect set, and `createdAt` through to that store. A later process reads the row back on a memory miss. Each row uses AES-256-GCM with the store key and a distinct AAD prefix, `lightdash-tools:oauth-client:v1`, binding the client id and the redirect set. Redirect URIs are not secret; the tag stops a store writer from swapping them. A miss, an expired row, or a failed tag is `invalid_client`, and a bad row is deleted. The lifetime is 24 hours, matching the in-memory client map. Keys use a prefix, table, or collection that cannot be read as a refresh handle. When the store is unset, clients stay process-local and a restart still returns `invalid_client`.

## Consequences

- Positive: users stay signed in across access-token expiry, bounded by the operator's absolute lifetime. Reuse and revocation work. Backends are operator-chosen. A process restart keeps a dynamic client the MCP client already registered, for 24 hours, when the store is on.
- Negative: adds a secret, three adapters plus an interface, a conformance suite, and a migration path. Long-lived upstream credentials now live in the store, so a store compromise exposes encrypted refresh tokens for every user.

## Open questions

- Confirm that the deployed Lightdash OAuth client includes the `refresh_token` grant. The library issues a refresh token when the client's `grants` list allows it. This repo cannot see a given installation's client row.
- The absolute lifetime has no code default. Operators set `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS`.

## References

- [Lightdash OAuth router](https://github.com/lightdash/lightdash/blob/main/packages/backend/src/routers/oauthRouter.ts)
- [Lightdash OAuth model](https://github.com/lightdash/lightdash/blob/main/packages/backend/src/models/OAuth2Model.ts)
- [Lightdash revocation contract](https://github.com/lightdash/lightdash/blob/main/docs/agent-identity/revocation.md)
- [@node-oauth/oauth2-server 5.3.0 refresh expiry](https://github.com/node-oauth/node-oauth2-server/blob/v5.3.0/lib/grant-types/abstract-grant-type.js)
