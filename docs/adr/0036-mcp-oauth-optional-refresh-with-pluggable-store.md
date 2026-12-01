# 36. MCP OAuth optional refresh with pluggable server-side store

Date: 2026-12-01

## Status

Proposed

Supersedes the refresh-storage parts of [19. MCP stateless protocol core without Redis ephemeral store](0019-mcp-stateless-protocol-core-without-redis-ephemeral-store.md) and the "not persisted" rule in [26. MCP OAuth uses a dual-leg, resource-bound token boundary](0026-mcp-oauth-dual-leg-token-boundary.md).

## Context

- Lightdash issues a `refresh_token` on the authorization-code grant. Refresh tokens are single-use and rotate on every refresh. Reuse of a consumed token revokes the family. Defaults: access token 1 hour, refresh token 2 weeks, both operator-configurable.
- The refresh window slides on each rotation (`node-oauth2-server` `saveToken`), so an active user never has to sign in again unless we add a cap.
- Refresh needs server-side state to detect reuse. A sealed refresh token inside the `ldmcp1.*` bearer cannot detect a replayed token.
- Multi-cloud operators need to choose their own storage backend.
- ADR-0019 keeps the `/oauth/*` handshake in-memory, so sticky routing still applies.

## Decision

1. **Opt-in.** `LIGHTDASH_TOOLS_OAUTH_STORE=postgres|redis|firestore`. Unset keeps today's behavior: no refresh, re-auth on expiry. Obsolete `LIGHTDASH_TOOLS_MCP_STORE` still fails closed.
2. **Store interface.** `put`, `consume` (atomic single-use: returns the record, `reused`, or `missing`), `revokeFamily`, `delete`. Keys are a digest of the MCP-side handle. Values are the upstream refresh token encrypted with AES-256-GCM, plus family id, first-issued time, and expiry. We keep the raw upstream token because we must send it to Lightdash, unlike Lightdash, which stores only digests as the issuer.
3. **Backends ship together.** Postgres, Redis, and Firestore adapters land in the first release. Each must pass one shared conformance suite that covers atomic single-use consume and concurrent refresh.
4. **Encryption key.** `LIGHTDASH_TOOLS_OAUTH_STORE_KEY` is a dedicated 32-byte secret, separate from the Lightdash client secret. Rotation procedure is required before release.
5. **Absolute lifetime (operator-set, no default).** `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS` is required whenever the store is enabled. Startup fails if it is unset. `firstIssuedAt` is preserved across rotations. Once `now > firstIssuedAt + max`, the server deletes the record and returns 401 with a re-auth signal.
6. **Refresh flow.** When the MCP access token expires, the server atomically consumes the stored refresh token, stores the rotated token, and mints a new `ldmcp1.*` token. Expiry values come from the Lightdash response, never from hard-coded assumptions.
7. **Failure modes.**
   - `invalid_grant` or reuse: return 401 with a re-auth signal, revoke the family locally, log a warning.
   - Absolute lifetime exceeded: same as above.
   - Backend unavailable: return a `UPSTREAM_*` error and keep the record.
8. **Replicas.** Refresh works across replicas through the store. The `/oauth/*` handshake stays in-memory and sticky, as in ADR-0019.

## Consequences

- Positive: users stay signed in across access-token expiry, bounded by the operator's absolute lifetime. Reuse and revocation work. Backends are operator-chosen.
- Negative: adds a secret, three adapters plus an interface, a conformance suite, and a migration path. Long-lived upstream credentials now live in the store, so a store compromise exposes encrypted refresh tokens for every user.

## Open questions

- Confirm the sliding-window behavior against Lightdash's pinned library version.
- Confirm that our Lightdash OAuth client includes the `refresh_token` grant.
- Choose the default value for the absolute lifetime in deployment docs, though the code will not set one.

## References

- [Lightdash OAuth router](https://github.com/lightdash/lightdash/blob/main/packages/backend/src/routers/oauthRouter.ts)
- [Lightdash OAuth model](https://github.com/lightdash/lightdash/blob/main/packages/backend/src/models/OAuth2Model.ts)
- [Lightdash revocation contract](https://github.com/lightdash/lightdash/blob/main/docs/agent-identity/revocation.md)
