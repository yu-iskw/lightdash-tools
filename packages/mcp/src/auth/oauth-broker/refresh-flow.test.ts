import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { verifyMcpAccessToken } from './mcp-access-token.js';
import { encryptRefreshToken } from './refresh-crypto.js';
import { digestOfRefreshToken, handleRefreshTokenGrant } from './refresh-grant.js';
import { InMemoryRefreshStore } from './refresh-store.js';
import { createOAuthBroker } from './routes.js';

import type { McpHttpConfig, OAuthRefreshConfig } from '../../config/load-mcp-config.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

function requireDigest(token: string): string {
  const digest = digestOfRefreshToken(token);
  if (!digest) throw new Error('malformed refresh token');
  return digest;
}
const STORE_KEY = Buffer.alloc(32, 5).toString('base64');

function refreshConfig(maxSessionSeconds = 86_400): OAuthRefreshConfig {
  return {
    kind: 'postgres',
    key: new SecretString(STORE_KEY),
    maxSessionSeconds,
    postgresUrl: new SecretString('postgres://refresh-flow.invalid/oauth'),
  };
}

function config(): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    oauthRefresh: refreshConfig(),
    requiredScopes: [],
    scopesSupported: [],
  });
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

async function issueBrokerTokens(upstream: { access: string; refresh: string }): Promise<{
  config: McpHttpConfig;
  store: InMemoryRefreshStore;
  accessToken: string;
  refreshToken: string;
}> {
  const httpConfig = config();
  const store = new InMemoryRefreshStore();
  const broker = createOAuthBroker(httpConfig, undefined, store);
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
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: upstream.access,
        refresh_token: upstream.refresh,
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    }),
  );

  const callbackRes = mockRes();
  await broker.handle(
    mockReq('GET', `/oauth/callback?code=upstream-code&state=${encodeURIComponent(brokerState!)}`),
    callbackRes,
    '/oauth/callback',
  );
  const code = new URL(String(callbackRes.headers.Location)).searchParams.get('code');

  const tokenRes = mockRes();
  await broker.handle(
    mockReq(
      'POST',
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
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
  const body = tokenRes.body as { access_token: string; refresh_token: string };
  return {
    config: httpConfig,
    store,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
  };
}

describe('oauth refresh flow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('issues an MCP refresh handle and rotates it without exposing the Lightdash refresh token', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    expect(issued.accessToken).toMatch(/^ldmcp1\./);
    expect(issued.refreshToken).toMatch(/^ldmcpr1\./);
    expect(issued.refreshToken).not.toContain('ld-refresh-1');
    expect(verifyMcpAccessToken(issued.config, issued.accessToken, RESOURCE)).toMatchObject({
      lightdashAccessToken: 'ld-access',
    });

    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: 'ld-access-2',
        refresh_token: 'ld-refresh-2',
        expires_in: 1800,
        token_type: 'Bearer',
      }),
    } as Response);

    const broker = createOAuthBroker(issued.config, undefined, issued.store);
    const refreshRes = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          resource: RESOURCE,
        }).toString(),
      ),
      refreshRes,
      '/oauth/token',
    );

    expect(refreshRes.statusCode).toBe(200);
    expect(refreshRes.headers['Cache-Control']).toBe('no-store');
    expect(refreshRes.headers.Pragma).toBe('no-cache');
    const rotated = refreshRes.body as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).toMatch(/^ldmcpr1\./);
    expect(rotated.refresh_token).not.toBe(issued.refreshToken);
    expect(JSON.stringify(rotated)).not.toContain('ld-refresh');
    expect(verifyMcpAccessToken(issued.config, rotated.access_token, RESOURCE)).toMatchObject({
      lightdashAccessToken: 'ld-access-2',
    });

    const sent = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1]?.body;
    expect(String(sent)).toContain('grant_type=refresh_token');
    expect(String(sent)).toContain('refresh_token=ld-refresh-1');

    const replay = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          resource: RESOURCE,
        }).toString(),
      ),
      replay,
      '/oauth/token',
    );
    expect(replay.statusCode).toBe(400);
    expect((replay.body as { error: string }).error).toBe('invalid_grant');

    const afterReuse = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: rotated.refresh_token,
          resource: RESOURCE,
        }).toString(),
      ),
      afterReuse,
      '/oauth/token',
    );
    expect(afterReuse.statusCode).toBe(400);
  });

  it('keeps the handle when Lightdash is unavailable and rejects it after the session cap', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: async () => 'unavailable',
      }),
    );

    const broker = createOAuthBroker(issued.config, undefined, issued.store);
    const unavailable = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          resource: RESOURCE,
        }).toString(),
      ),
      unavailable,
      '/oauth/token',
    );
    expect(unavailable.statusCode).toBe(503);

    const digest = requireDigest(issued.refreshToken);
    const stored = await issued.store.consume(digest);
    expect(stored.status).toBe('ok');
    if (stored.status !== 'ok') return;
    await issued.store.release(digest);

    const expired = await handleRefreshTokenGrant({
      config: { ...issued.config, oauthRefresh: refreshConfig(60) },
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: RESOURCE,
      nowMs: stored.record.firstIssuedAtMs + 61_000,
    });
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('invalid_grant');
    expect(expired.body.error_description).toBe('Session expired. Log in again.');
  });

  it('drops the consumed handle when the broker token cannot be minted', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 0,
          token_type: 'Bearer',
        }),
      }),
    );

    const first = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: RESOURCE,
    });
    expect(first.status).toBe(400);

    const retry = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: RESOURCE,
    });
    expect(retry.status).toBe(400);
    expect(retry.body.error_description).toBe('Invalid or expired refresh token');
  });

  it('releases the handle on client_id or resource mismatch and accepts omitted resource', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const broker = createOAuthBroker(issued.config, undefined, issued.store);

    const badClient = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          client_id: 'other-client',
          resource: RESOURCE,
        }).toString(),
      ),
      badClient,
      '/oauth/token',
    );
    expect(badClient.statusCode).toBe(400);
    expect((badClient.body as { error_description: string }).error_description).toBe(
      'client_id mismatch',
    );

    const badResource = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: 'https://mcp.example.com/content-reader/v1/mcp',
    });
    expect(badResource.status).toBe(400);
    expect(badResource.body.error_description).toBe('resource mismatch');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      }),
    );

    const okOmittedResource = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
        }).toString(),
      ),
      okOmittedResource,
      '/oauth/token',
    );
    expect(okOmittedResource.statusCode).toBe(200);
    expect(okOmittedResource.headers['Cache-Control']).toBe('no-store');
  });

  it('drops the handle when upstream does not return a rotated refresh token', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'ld-access-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      }),
    );

    const failed = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: RESOURCE,
    });
    expect(failed.status).toBe(400);
    expect(failed.body.error_description).toBe('Upstream refresh did not rotate the refresh token');
  });

  it('does not revoke another family when a store row is forged', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const attackerHandle = 'attacker-chosen-handle';
    const victimDigest = requireDigest(issued.refreshToken);
    const attackerDigest = requireDigest(`ldmcpr1.${attackerHandle}`);
    const victim = await issued.store.consume(victimDigest);
    expect(victim.status).toBe('ok');
    if (victim.status !== 'ok') return;
    await issued.store.release(victimDigest);

    await issued.store.put(attackerDigest, {
      ...victim.record,
      encryptedRefreshToken: 'not-a-ciphertext',
    });

    const forged = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: `ldmcpr1.${attackerHandle}`,
      resource: RESOURCE,
    });
    expect(forged.status).toBe(400);
    expect(forged.body.error).toBe('invalid_grant');

    const stillThere = await issued.store.consume(victimDigest);
    expect(stillThere.status).toBe('ok');
  });

  it('rejects a store row whose session start was extended', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const digest = requireDigest(issued.refreshToken);
    const stored = await issued.store.consume(digest);
    expect(stored.status).toBe('ok');
    if (stored.status !== 'ok') return;

    const extendedAt = stored.record.firstIssuedAtMs + 86_400_000;
    await issued.store.put(digest, {
      ...stored.record,
      firstIssuedAtMs: extendedAt,
      encryptedRefreshToken: encryptRefreshToken(Buffer.from(STORE_KEY, 'base64'), 'ld-refresh-1', {
        handleDigest: digest,
        familyId: stored.record.familyId,
        clientId: stored.record.clientId,
        resource: stored.record.resource,
        scope: stored.record.scope,
        firstIssuedAtMs: stored.record.firstIssuedAtMs,
      }),
    });

    const extended = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      resource: RESOURCE,
      nowMs: extendedAt + 1_000,
    });
    expect(extended.status).toBe(400);
    expect(extended.body.error_description).toBe('Invalid refresh token');
  });
});
