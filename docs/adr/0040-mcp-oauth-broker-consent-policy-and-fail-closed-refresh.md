# 40. MCP OAuth broker consent policy and fail-closed refresh

Date: 2026-12-05

## Status

Accepted

Amends [37. MCP OAuth optional refresh with pluggable server-side store](0037-mcp-oauth-optional-refresh-with-pluggable-store.md) and [38. MCP OAuth sealed refresh without a store](0038-mcp-oauth-sealed-refresh-without-a-store.md): the retry rule in ADR-0038 decision 3 and the "retryable upstream failure keeps the handle" behaviour of ADR-0037 are replaced by the failure semantics below. Supersedes ADR-0038: storage-free sealed refresh is removed (decision 9).

Supersedes [27. Extra invoke origins advertise host-aware OAuth metadata](0027-mcp-oauth-extra-invoke-origins.md): extra invoke origins are removed in favour of one canonical origin (decision 10).

This ADR covers milestone M1 of the OAuth production-hardening RFC (immediate safety). Grant v2, a dedicated keyring, `ldmcpr2`, the adapter split, the distributed handshake, revocation and Terraform (M2–M6) are not decided here.

## Context

The broker is a dual-leg OAuth server: MCP clients register dynamically (DCR) and authorize against the broker, and the broker authorizes against Lightdash with one static confidential client. Lightdash's consent screen names that static client, not the MCP client that will receive the token.

With open DCR and no broker-side approval, any party can register a client with its own redirect URI and send a victim a broker authorize link. If the victim already has a Lightdash session, Lightdash may approve the static client again with no prompt, and the broker would issue a code to the attacker's redirect URI (confused deputy; MCP Security Best Practices). The previous threat model listed this as **Open**.

Refresh also had ambiguous failure handling. A refresh that reached Lightdash and then timed out or returned 5xx was treated as retryable. Lightdash may already have rotated the upstream token, so a retry either fails or, worse, uses a token another party now holds. Lightdash `main` only revokes a refresh family on reuse in strict mode or for agent-connection grants, so the broker cannot rely on upstream reuse detection.

## Decision

1. **Consent is always shown; the client policy is a setting.**
   - There is no setting that skips the broker consent page.
   - `LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION=true|false` (default `true`). With `false`, `/oauth/register` returns 404, AS metadata omits `registration_endpoint`, and only managed clients can authorize or refresh.
   - `LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE`: an operator JSON file of pre-registered public clients (`client_id`, `client_name`, `redirect_uris`). Their consent page shows the configured name as an administrator-registered client. A managed entry restricts the client id and redirect URIs; it does not authenticate the application, because a public client id is not a secret.
   - DCR off requires at least one managed client. These settings are rejected outside hosted OAuth mode.
2. **Consent page.** `GET /oauth/authorize` validates the request, stores a 10-minute one-time consent record and returns a server-rendered page with no scripts. The page shows the client (the configured name, labelled "administrator-registered client", for managed clients; "unverified application" for dynamic ones, whose self-declared names are not shown), a warning for loopback and custom-scheme redirects that the local application cannot be verified (any local process can claim them; MCP Security Best Practices), the redirect URI and its destination, the Lightdash URL, the MCP endpoint, and the session cap. Responses carry a nonce CSP with `default-src 'none'` and `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store` and `nosniff`. The consent page uses `Referrer-Policy: same-origin` so its own form POST carries the real `Origin` (under `no-referrer` browsers send `Origin: null`); error pages and every redirect to Lightdash or the client use `no-referrer`.
3. **Browser binding.** Two `__Host-` cookie families (Secure, HttpOnly, SameSite=Lax, Path=/), named per flow so tabs do not collide:
   - `__Host-ldmcp-consent-<tag>` is set with the page. The approving `POST /oauth/authorize` must carry it, must not be cross-origin (`Origin`) or cross-site (`Sec-Fetch-Site`), and consumes the consent once.
   - `__Host-ldmcp-auth-<tag>` is set when the broker redirects to Lightdash. The callback must carry it. A callback without the cookie is rejected **before** the pending authorization is consumed.
   - Only SHA-256 digests are stored server-side.
4. **Authorization responses.** Every redirect to the client carries RFC 9207 `iss`, and metadata sets `authorization_response_iss_parameter_supported`. Upstream error descriptions are never forwarded; errors map to `access_denied` or `server_error`. Authorization requests with duplicate singleton parameters, or more than one `resource` are rejected before any state is created. `code_challenge_method=S256` must be explicit: RFC 7636 §4.3 defines an omitted method as `plain`, which is refused. Redirect URIs use an allowlist: https with a host, http on loopback (`localhost`, `127.0.0.1`, `[::1]`; RFC 8252 §7.3), reverse-domain private-use schemes (RFC 8252 §7.1, e.g. `com.example.app:`), and `cursor:` as a named compatibility exception. Everything else (`javascript:`, `data:`, `file:`, bare custom schemes, non-loopback http) is refused at registration, and the consent page shows the exact URI. A loopback redirect may use any port, for managed and dynamic clients alike, with scheme, host, path and query fixed (RFC 8252 §7.3): native clients reuse a registration after restarting on a new port. `localhost` is included because common MCP clients register it; any local process can bind either form, so it adds no new exposure. Errors follow RFC 6749 §4.1.2.1: a bad `client_id` or `redirect_uri` (or a malformed request before they are known) is shown locally; once both are validated, every other error (`unsupported_response_type`, `invalid_scope`, `invalid_target`, PKCE) redirects to the client with `state` and `iss`.
5. **One-time takes.** Consent, pending authorization and code takes validate a predicate before consuming and never restore. A replayed code is gone and gets `invalid_grant` "Invalid or expired code", like a wrong or unknown one. It does not revoke tokens minted by the first redemption: RFC 6749 §4.1.2 says SHOULD, and PKCE plus the client, redirect and resource binding already tie the code to the client that started the flow. Replay markers would add state for little gain.
6. **Token endpoint.** Bodies are protocol-native: `/oauth/token` and the consent POST accept only form encoding, `/oauth/register` only JSON; anything else is `invalid_request`. Duplicate singleton parameters are `invalid_request`. All token responses are `no-store`. Refresh requires `client_id` and `resource`. Each grant records its client kind (`managed` or `dynamic`), bound into the record's authenticated encryption; refresh checks the current policy for that kind, so a removed managed client, or any dynamic client once registration is off, can no longer renew. In store mode the handle is consumed before the binding check, so a mismatched client or resource, or a client the policy no longer admits, revokes the family rather than releasing the handle to whoever presented it.
   - **No scopes.** OAuth mode already refuses `LIGHTDASH_TOOLS_MCP_REQUIRED_SCOPES` and `LIGHTDASH_TOOLS_MCP_SCOPES_SUPPORTED`, so the broker never grants a scope. A non-empty `scope` on authorize (redirected) or refresh (400) is refused with `invalid_scope` (RFC 6749 §3.3: the server may refuse a scope it does not grant, and ignoring it would silently grant less than asked); an empty `scope` is treated as absent. Authorization codes, `ldmcp1` access tokens, `ldmcpr1` refresh tokens and token responses carry no scope. Authorization is Lightdash RBAC plus the profile tool surface (ADR-0006).
7. **Fail-closed upstream outcomes.** Every Lightdash token call is classified:
   - `not_dispatched` (DNS failure, connection refused, unreachable, connect timeout): the request provably never reached Lightdash. The handle is released and the client gets `503 temporarily_unavailable`.
   - `rejected` (4xx other than 408/429): the family is revoked; `invalid_grant`.
   - `unknown` (408, 429, 5xx, reset or timeout after connect, malformed 2xx): the family is revoked; `invalid_grant` "Upstream refresh outcome is unknown. Log in again."
   - A success without a new refresh token, or with the old one, is treated as non-rotating and rejected.
     Upstream calls refuse redirects, read at most 64 KiB, and require a bearer `token_type`, an `expires_in` that is a safe integer from 1 second to 366 days (fractions are malformed, not rounded), and token strings of at most 8 KiB.
8. **Lifetime caps.** Broker access tokens last at most `LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS` (default 900, range 60–3600), the upstream expiry, and the session end, whichever is first. `LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS` is capped at 90 days. Minting refuses an `ldmcp1` token longer than the resource server's 16 KiB verify limit, so an upstream token at the 8 KiB cap still verifies.
9. **Sealed mode is removed.** `LIGHTDASH_TOOLS_OAUTH_STORE` accepts only `postgres`, `redis` or `firestore`; `sealed` fails startup. A sealed refresh token cannot be single-use or revoked, and Lightdash does not revoke a plain client's family on reuse, so a stolen copy refreshes until the session cap (RFC 9700 §4.14.2 requires sender-constraining or rotation with reuse detection). Without a store, refresh is off and DCR registrations live in process memory.
10. **One canonical issuer.** Protected-resource metadata `authorization_servers` and authorization-server metadata (`issuer`, authorize, token, registration) always use the `LIGHTDASH_TOOLS_MCP_PUBLIC_URL` origin, whatever the request `Host` (RFC 8414 §3.3: the metadata `issuer` must match the URL it was fetched from, and RFC 9207 `iss` must be stable). MCP resources live on the same origin, so extra invoke origins are removed and `LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS` fails startup. With one issuer every client already had to reach `PUBLIC_URL` to sign in, so a second origin only renamed the resource. Private networks get the same effect without code: split-horizon DNS for the public hostname, or Cloud Run internal ingress on the same URL.

## Consequences

- Positive: the confused deputy through open DCR is mitigated, with no setting that turns the mitigation off. Ambiguous upstream outcomes can no longer leave two parties holding a live refresh chain. A refresh presented by the wrong client or for the wrong resource ends that session in store mode.
- Negative: every sign-in has one extra click. A replayed authorization code does not end the session it minted. A transient upstream 5xx during refresh signs the user out. Clients that omit `resource` on refresh, or send JSON to `/oauth/token`, are rejected (the MCP TypeScript SDK sends form bodies with `resource`). Stored refresh records drop the scope field, so refresh tokens issued before this change no longer decrypt (nothing is deployed yet). Deployments without a database lose refresh; clients sign in again when the access token expires. Clients that send a scope, omit `code_challenge_method`, or use a bare custom scheme are refused. Private-network clients must reach `PUBLIC_URL`. The consent page cannot prove which native application is asking; it relies on the user having started the connection.
- Deferred:
  - The store-mode v1 grant still consumes before checking its binding, so a mismatch revokes instead of being refused; atomic validate-before-consume is M2 grant v2.
  - The pending/consent handshake and code store stay in memory (sticky `/oauth/*`); a distributed handshake is the next priority for multi-instance deployments.
  - The absolute session expiry is carried in the encrypted record, not an immutable family row.
  - DCR registration expiry is not enforced on refresh; Client ID Metadata Documents are not supported; `offline_access` is not advertised.
  - Token revocation (RFC 7009) and inactivity expiry.

## OAuth library evaluation

Checked before building the remaining refresh lifecycle. No library is adopted now:

- `@modelcontextprotocol/server` 2.4.0 (the version in use) ships no authorization-server code, only the resource side.
- `oidc-provider` covers PKCE, RFC 8707, DCR and refresh rotation behind storage adapters. It is an OpenID provider with its own sessions, interactions and token formats. The Lightdash upstream leg and the consent page would still be custom interaction code, and its access tokens are either opaque (storage on every MCP request, which breaks stateless execution) or JWTs that cannot carry the encrypted downstream credential. It would replace parameter parsing, not the security-critical parts.
- `@node-oauth/oauth2-server` has no RFC 8707, DCR or RFC 9207 support; those, consent and the upstream leg would remain hand-written.
- `oauth4webapi` could validate the upstream Lightdash token responses, but the bounded read, redirect refusal and `not_dispatched` classification would remain ours. Revisit if the upstream leg grows.

Re-evaluate if the broker needs OpenID Connect, client authentication beyond public clients, or more grant types.
