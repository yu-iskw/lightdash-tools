import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { verifyMcpAccessToken } from './mcp-access-token.js';
import { InMemoryOAuthBrokerStore } from './pending-store.js';
import { createOAuthBroker } from './routes.js';
import { createSealedClientCodec } from './sealed-client.js';
import { openSealedRefreshToken, sealRefreshToken } from './sealed-refresh.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { OAuthBroker } from './routes.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

function httpConfig(maxSessionSeconds = 86_400): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    oauthRefresh: { kind: 'sealed', maxSessionSeconds },
    requiredScopes: [],
    scopesSupported: [],
  });
}

function brokerFor(config: McpHttpConfig): OAuthBroker {
  return createOAuthBroker(
    config,
    new InMemoryOAuthBrokerStore({ sealedClients: createSealedClientCodec(config) }),
  );
}

function mockRes(): ServerResponse & {
  statusCode: number;
  body: unknown;
  headers: Record<string, unknown>;
} {
  const state = {
    statusCode: 0,
    body: undefined as unknown,
    headers: {} as Record<string, unknown>,
  };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    get body() {
      return state.body;
    },
    get headers() {
      return state.headers;
    },
    writeHead(code: number, headers?: Record<string, unknown>) {
      state.statusCode = code;
      state.headers = { ...state.headers, ...headers };
      return res;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        state.body = JSON.parse(text) as unknown;
      }
      return res;
    },
  };
  return res as unknown as ServerResponse & typeof state;
}

function mockReq(method: string, url: string, body?: string): IncomingMessage {
  const req = new EventEmitter() as EventEmitter & IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'mcp.example.com',
    ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
  };
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body, 'utf8'));
    req.emit('end');
  });
  return req;
}

function tokenResponse(body: Record<string, unknown>, status = 200): Response {
  const raw = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async () => body,
  } as Response;
}

async function issueTokens(upstreamRefresh = 'ld-refresh-1'): Promise<{
  config: McpHttpConfig;
  refreshToken: string;
  clientId: string;
}> {
  const config = httpConfig();
  const broker = brokerFor(config);
  const redirectUri = 'http://127.0.0.1:8787/callback';
  const verifier = 'test-verifier-value-1234567890';
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const registerRes = mockRes();
  await broker.handle(
    mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
    registerRes,
    '/oauth/register',
  );
  const clientId = (registerRes.body as { client_id: string }).client_id;

  const authorizeRes = mockRes();
  await broker.handle(
    mockReq(
      'GET',
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256` +
        `&resource=${encodeURIComponent(RESOURCE)}`,
    ),
    authorizeRes,
    '/oauth/authorize',
  );
  const brokerState = new URL(String(authorizeRes.headers.Location)).searchParams.get('state');

  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      tokenResponse({
        access_token: 'ld-access',
        refresh_token: upstreamRefresh,
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    ),
  );

  const callbackRes = mockRes();
  await broker.handle(
    mockReq('GET', `/oauth/callback?code=ld-code&state=${encodeURIComponent(brokerState ?? '')}`),
    callbackRes,
    '/oauth/callback',
  );
  const redirected = new URL(String(callbackRes.headers.Location));
  const code = redirected.searchParams.get('code');

  const tokenRes = mockRes();
  await broker.handle(
    mockReq(
      'POST',
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: RESOURCE,
      }).toString(),
    ),
    tokenRes,
    '/oauth/token',
  );
  expect(tokenRes.statusCode).toBe(200);
  return {
    config,
    clientId,
    refreshToken: (tokenRes.body as { refresh_token: string }).refresh_token,
  };
}

async function refresh(
  config: McpHttpConfig,
  refreshToken: string,
  extra?: Record<string, string>,
): Promise<ServerResponse & { statusCode: number; body: unknown }> {
  const res = mockRes();
  await brokerFor(config).handle(
    mockReq(
      'POST',
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        resource: RESOURCE,
        ...extra,
      }).toString(),
    ),
    res,
    '/oauth/token',
  );
  return res;
}

describe('sealed oauth refresh flow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rotates on a new broker process and keeps the original session start', async () => {
    const issued = await issueTokens();
    expect(issued.refreshToken).toMatch(/^ldmcpr1\./);
    expect(issued.refreshToken).not.toContain('ld-refresh-1');
    const first = openSealedRefreshToken(issued.config, issued.refreshToken);
    expect(first?.upstreamRefresh).toBe('ld-refresh-1');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        tokenResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      ),
    );

    const rotated = await refresh(issued.config, issued.refreshToken);
    expect(rotated.statusCode).toBe(200);
    const body = rotated.body as { access_token: string; refresh_token: string };
    expect(body.refresh_token).not.toBe(issued.refreshToken);
    expect(JSON.stringify(body)).not.toContain('ld-refresh');
    expect(verifyMcpAccessToken(issued.config, body.access_token, RESOURCE)).toMatchObject({
      lightdashAccessToken: 'ld-access-2',
    });
    expect(openSealedRefreshToken(issued.config, body.refresh_token)?.firstIssuedAtMs).toBe(
      first?.firstIssuedAtMs,
    );
    expect(openSealedRefreshToken(issued.config, body.refresh_token)?.upstreamRefresh).toBe(
      'ld-refresh-2',
    );
  });

  it('rejects a mismatched client id and a session past the cap without calling Lightdash', async () => {
    const issued = await issueTokens();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const mismatch = await refresh(issued.config, issued.refreshToken, {
      client_id: 'someone-else',
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.body).toMatchObject({ error: 'invalid_grant' });

    const expiredConfig = httpConfig(60);
    const stale = sealRefreshToken(expiredConfig, {
      upstreamRefresh: 'ld-refresh-old',
      clientId: issued.clientId,
      resource: RESOURCE,
      firstIssuedAtMs: Date.now() - 120_000,
    });
    const capped = await refresh(expiredConfig, stale);
    expect(capped.statusCode).toBe(400);
    expect(capped.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Session expired. Log in again.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns invalid_grant when Lightdash rejects and keeps the token when Lightdash is down', async () => {
    const issued = await issueTokens();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse({ error: 'invalid_grant' }, 400))
      .mockResolvedValueOnce(tokenResponse({ error: 'temporarily_unavailable' }, 503))
      .mockResolvedValueOnce(
        tokenResponse({
          access_token: 'ld-access-3',
          refresh_token: 'ld-refresh-3',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const rejected = await refresh(issued.config, issued.refreshToken);
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toMatchObject({ error: 'invalid_grant' });

    const down = await refresh(issued.config, issued.refreshToken);
    expect(down.statusCode).toBe(503);
    expect(down.body).toMatchObject({ error: 'temporarily_unavailable' });

    const recovered = await refresh(issued.config, issued.refreshToken);
    expect(recovered.statusCode).toBe(200);
  });
});
