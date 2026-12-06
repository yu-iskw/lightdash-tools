# Cursor / Claude Code: Lightdash MCP (OAuth broker)

Connect Cursor or Claude Code to a hosted `@lightdash-tools/mcp` server. Clients use **URL-only** config. Server OAuth setup and env reference: [mcp-oauth.md](mcp-oauth.md). Architecture: [ADR-0007](../adr/0007-mcp-http-transport-auth-modes-sdk-v2.md).

## Prerequisites

1. MCP HTTP server in hosted OAuth mode (see [mcp-oauth.md](mcp-oauth.md) — `LIGHTDASH_URL`, `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`, `LIGHTDASH_TOOLS_OAUTH_CLIENT_ID`, `LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET`).
2. Lightdash OAuth app redirect URI registered as `{PUBLIC_URL}/oauth/callback`.
3. Client supports Streamable HTTP + OAuth discovery (quit/reopen Cursor after `mcp.json` changes).

## Flow

```text
Client → POST /semantic-layer/v1/mcp (no token) → 401 + WWW-Authenticate
Client → GET PRM → authorization_servers = PUBLIC_URL
Client → OAuth with MCP broker (/oauth/authorize → Lightdash → /oauth/callback)
Client → POST MCP with Bearer access token
MCP    → Lightdash API with same Bearer token
```

## Client configuration (URL only)

| Scope   | Path                 |
| :------ | :------------------- |
| Project | `.cursor/mcp.json`   |
| Global  | `~/.cursor/mcp.json` |

```json
{
  "mcpServers": {
    "lightdash": {
      "url": "https://lightdash-mcp.example.com/semantic-layer/v1/mcp"
    }
  }
}
```

Replace the host with your `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`. Path is profile-owned: `/semantic-layer/v1/mcp`.

Private-network clients on an extra invoke origin are a different contract — see [mcp-oauth.md](mcp-oauth.md#extra-invoke-origins-private-load-balancer--internal-dns). Cursor / Claude Code should keep using public HTTPS.

**Do not** put `LIGHTDASH_TOOLS_OAUTH_CLIENT_ID` / `_SECRET` (or any Lightdash client secret) in Cursor or Claude Code config.

## Local smoke (Cloudflare Tunnel)

Use Cloudflare quick tunnel so Cursor’s post-callback Mozilla GETs to PRM/AS metadata are not blocked by free-ngrok interstitials. Set `LIGHTDASH_TOOLS_MCP_PUBLIC_URL` before (or immediately when) starting OAuth-mode MCP — startup fails without it.

1. Ensure Compose publishes MCP on host port 3100 (`docker-compose.dev.yml`), then start a quick tunnel:

   ```bash
   cloudflared tunnel --url http://127.0.0.1:3100
   ```

2. Copy the printed `https://*.trycloudflare.com` URL into gitignored `.env` as `LIGHTDASH_TOOLS_MCP_PUBLIC_URL`, and into `.cursor/mcp.json` as the MCP `url` host (`…/semantic-layer/v1/mcp`).

3. Start (or recreate) MCP so it picks up `.env`. Wait for `healthy` in `docker compose -f docker-compose.dev.yml ps` (Compose probes `GET /health/live`) before relying on the tunnel:

   ```bash
   docker compose -f docker-compose.dev.yml up --build -d
   ```

   To exercise refresh, set `LIGHTDASH_TOOLS_OAUTH_STORE` and `COMPOSE_PROFILES` to the same name before that command. See [Local Compose](mcp-oauth.md#local-compose).

4. Register in Lightdash:

   ```text
   {PUBLIC_URL}/oauth/callback
   ```

5. Reconnect the MCP server in Cursor (quit/reopen after `mcp.json` changes if needed).

Quick tunnels are ephemeral — when the hostname changes, update `.env`, recreate Compose, and update the Lightdash redirect URI.

## Optional project pin

Clients/gateways may send `X-Lightdash-Project: <projectUuid>` so the MCP process pins tools to that project ([ADR-0008](../adr/0008-mcp-request-scope-and-hardening.md)).

## Troubleshooting

- Sign-in opens an **Allow access to Lightdash?** page on the MCP host before Lightdash → this is the broker consent page (ADR-0040). Approve, then sign in to Lightdash in the same browser. "Approve the request in the same browser" or "Finish signing in in the same browser" means cookies were blocked or the flow switched browsers; start the sign-in again. The page is always shown; for operator-managed clients it shows a verified name ([mcp-oauth.md](mcp-oauth.md#consent-and-client-policy)).
- `invalid_client` / `Unknown client_id` after an MCP process restart → Claude Code keeps the saved `client_id`. `LIGHTDASH_TOOLS_OAUTH_STORE=sealed` (experimental; also needs `LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED=true`) keeps that id inside the client id itself. A Postgres, Redis, or Firestore store reads the registration back. When the store is unset, the registration lives only in that process. Run `claude mcp logout <name>`, then log in again so Claude calls `/oauth/register`.
- `401` without `resource_metadata` → server not in OAuth mode (missing client credentials / public URL).
- OAuth redirect errors → confirm Lightdash app redirect is exactly `{PUBLIC_URL}/oauth/callback`.
- Discovery fails → open `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` on the MCP host.
- Identity works but tools fail → check Lightdash RBAC for that user; MCP does not reimplement object permissions.
- OAuth token exchange from Cursor’s loopback page (`http://localhost:8787`) needs CORS on broker routes. The server reflects `Origin` on `/oauth/*` and discovery independently of `LIGHTDASH_TOOLS_MCP_ALLOWED_ORIGINS` (profile MCP routes stay allowlist-gated).
- **`Unexpected token 'Y', "You are ab"... is not valid JSON`** / Cursor log `OAuth callback exchange failed` → browser-UA GET hit an **HTML interstitial** (classic **free ngrok** `ERR_NGROK_6024`). Do **not** use free ngrok for Cursor OAuth. Use [Cloudflare Tunnel](#local-smoke-cloudflare-tunnel) (or another public HTTPS edge without an interstitial). Confirm:

  ```bash
  curl -sS -A 'Mozilla/5.0' -H 'Accept: application/json' \
    "$PUBLIC_URL/.well-known/oauth-authorization-server" | head -c 80
  ```

  If you see `You are about to visit`, change the public edge. Bare `curl` without a browser `User-Agent` can still return JSON and is misleading.
