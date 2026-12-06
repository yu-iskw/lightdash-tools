# 40. MCP OAuth broker consent policy and fail-closed refresh

Date: 2026-12-05

## Status

Accepted

Amends [37. MCP OAuth optional refresh with pluggable server-side store](0037-mcp-oauth-optional-refresh-with-pluggable-store.md) and [38. MCP OAuth sealed refresh without a store](0038-mcp-oauth-sealed-refresh-without-a-store.md): the retry rule in ADR-0038 decision 3 and the "retryable upstream failure keeps the handle" behaviour of ADR-0037 are replaced by the failure semantics below. Sealed mode becomes an explicit experimental opt-in.

This ADR covers milestone M1 of the OAuth production-hardening RFC (immediate safety). Grant v2, a dedicated keyring, `ldmcpr2`, the adapter split, the distributed handshake, revocation and Terraform (M2–M6) are not decided here.

## Context

The broker is a dual-leg OAuth server: MCP clients register dynamically (DCR) and authorize against the broker, and the broker authorizes against Lightdash with one static confidential client. Lightdash's consent screen names that static client, not the MCP client that will receive the token.

With open DCR and no broker-side approval, any party can register a client with its own redirect URI and send a victim a broker authorize link. If the victim already has a Lightdash session, Lightdash may approve the static client again with no prompt, and the broker would issue a code to the attacker's redirect URI (confused deputy; MCP Security Best Practices). The previous threat model listed this as **Open**.

Refresh also had ambiguous failure handling. A refresh that reached Lightdash and then timed out or returned 5xx was treated as retryable. Lightdash may already have rotated the upstream token, so a retry either fails or, worse, uses a token another party now holds. Lightdash `main` only revokes a refresh family on reuse in strict mode or for agent-connection grants, so the broker cannot rely on upstream reuse detection.

## Decision

1. **Consent is always shown; the client policy is a setting.**
   - There is no setting that skips the broker consent page.
   - `LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION=true|false` (default `true`). With `false`, `/oauth/register` returns 404, AS metadata omits `registration_endpoint`, and only managed clients can authorize or refresh.
   - `LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE`: an operator JSON file of pre-registered public clients (`client_id`, `client_name`, `redirect_uris`). Their consent page shows the operator-verified name.
   - DCR off requires at least one managed client. These settings are rejected outside hosted OAuth mode.
2. **Consent page.** `GET /oauth/authorize` validates the request, stores a 10-minute one-time consent record and returns a server-rendered page with no scripts. The page shows the client (an operator-verified name for managed clients; "unverified application" for dynamic ones, whose self-declared names are not shown), the redirect URI and its destination, the Lightdash URL, the MCP endpoint, and the session cap. Responses carry a nonce CSP with `default-src 'none'` and `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store` and `nosniff`. The consent page uses `Referrer-Policy: same-origin` so its own form POST carries the real `Origin` (under `no-referrer` browsers send `Origin: null`); error pages and every redirect to Lightdash or the client use `no-referrer`.
3. **Browser binding.** Two `__Host-` cookie families (Secure, HttpOnly, SameSite=Lax, Path=/), named per flow so tabs do not collide:
   - `__Host-ldmcp-consent-<tag>` is set with the page. The approving `POST /oauth/authorize` must carry it, must not be cross-origin (`Origin`) or cross-site (`Sec-Fetch-Site`), and consumes the consent once.
   - `__Host-ldmcp-auth-<tag>` is set when the broker redirects to Lightdash. The callback must carry it. A callback without the cookie is rejected **before** the pending authorization is consumed.
   - Only SHA-256 digests are stored server-side.
4. **Authorization responses.** Every redirect to the client carries RFC 9207 `iss`, and metadata sets `authorization_response_iss_parameter_supported`. Upstream error descriptions are never forwarded; errors map to `access_denied` or `server_error`. Authorization requests with duplicate singleton parameters, more than one `resource` or a non-S256 challenge are rejected before any state is created. Custom-scheme redirect URIs stay allowed for native clients (RFC 8252 §7.1, e.g. `cursor://`); `javascript:`, `data:`, `vbscript:`, `file:` and `blob:` are refused, and the consent page shows the exact URI.
5. **One-time takes.** Consent, pending authorization and code takes validate a predicate before consuming and never restore. A replayed code is gone and gets `invalid_grant` "Invalid or expired code", like a wrong or unknown one. It does not revoke tokens minted by the first redemption: RFC 6749 §4.1.2 says SHOULD, and PKCE plus the client, redirect and resource binding already tie the code to the client that started the flow. Replay markers would add state for little gain.
6. **Token endpoint.** Bodies are protocol-native: `/oauth/token` and the consent POST accept only form encoding, `/oauth/register` only JSON; anything else is `invalid_request`. Duplicate singleton parameters are `invalid_request`. All token responses are `no-store`. Refresh requires `client_id` and `resource`. In store mode the handle is consumed before the binding check, so a mismatched client or resource revokes the family rather than releasing the handle to whoever presented it. A sealed token has no server-side state: a mismatch is refused, and `invalid_grant` never revokes a sealed token.
   - **No scopes.** OAuth mode already refuses `LIGHTDASH_TOOLS_MCP_REQUIRED_SCOPES` and `LIGHTDASH_TOOLS_MCP_SCOPES_SUPPORTED`, so the broker never grants a scope. The client `scope` parameter is ignored, and authorization codes, `ldmcp1` access tokens, `ldmcpr1` refresh tokens (sealed and stored) and token responses carry no scope. Authorization is Lightdash RBAC plus the profile tool surface (ADR-0006).
7. **Fail-closed upstream outcomes.** Every Lightdash token call is classified:
   - `not_dispatched` (DNS failure, connection refused, unreachable, connect timeout): the request provably never reached Lightdash. The handle is released and the client gets `503 temporarily_unavailable`.
   - `rejected` (4xx other than 408/429): the family is revoked; `invalid_grant`.
   - `unknown` (408, 429, 5xx, reset or timeout after connect, malformed 2xx): the family is revoked; `invalid_grant` "Upstream refresh outcome is unknown. Log in again."
   - A success without a new refresh token, or with the old one, is treated as non-rotating and rejected.
     Upstream calls refuse redirects, read at most 64 KiB, and require a bearer `token_type`, an `expires_in` that is a safe integer from 1 second to 366 days (fractions are malformed, not rounded), and token strings of at most 8 KiB.
8. **Lifetime caps.** Broker access tokens last at most `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS` (default 900, range 60–3600), the upstream expiry, and the session end, whichever is first. `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS` is capped at 90 days for store modes and 7 days for sealed mode.
9. **Sealed mode is experimental.** `LIGHTDASH_TOOLS_OAUTH_STORE=sealed` also requires `LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED=true` and logs a warning at startup.

## Consequences

- Positive: the confused deputy through open DCR is mitigated, with no setting that turns the mitigation off. Ambiguous upstream outcomes can no longer leave two parties holding a live refresh chain. A refresh presented by the wrong client or for the wrong resource ends that session in store mode.
- Negative: every sign-in has one extra click. A replayed authorization code does not end the session it minted. A transient upstream 5xx during refresh signs the user out. Clients that omit `resource` on refresh, or send JSON to `/oauth/token`, are rejected (the MCP TypeScript SDK sends form bodies with `resource`). Sealed and stored refresh records drop the scope field, so refresh tokens issued before this change no longer decrypt (nothing is deployed yet). Existing sealed deployments fail to start until the flag is set.
- Deferred: DCR registration expiry is not enforced on refresh; the store-mode v1 grant still consumes before checking its binding (atomic validate-before-consume is M2 grant v2, so a mismatch revokes instead); `offline_access` is not advertised; the pending/consent handshake stays in memory (sticky `/oauth/*`).
