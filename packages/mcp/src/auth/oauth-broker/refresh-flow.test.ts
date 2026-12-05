import { createHash } from 'node:crypto';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { verifyMcpAccessToken } from './mcp-access-token.js';
import { encryptRefreshToken } from './refresh-crypto.js';
import { digestOfRefreshToken, handleRefreshTokenGrant } from './refresh-grant.js';
import { InMemoryRefreshStore } from './refresh-store.js';
import { createOAuthBroker } from './routes.js';
import {
  authorizeAndApprove,
  completeCallback,
  mockReq,
  mockRes,
  upstreamResponse,
} from './test-broker-flow.js';

import type { McpHttpConfig, OAuthRefreshConfig } from '../../config/load-mcp-config.js';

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
    accessMaxSeconds: 900,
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

const REDIRECT_URI = 'http://127.0.0.1:8787/callback';

async function redeemCode(
  broker: ReturnType<typeof createOAuthBroker>,
  input: { clientId: string; code: string; verifier: string },
): Promise<ReturnType<typeof mockRes>> {
  const res = mockRes();
  await broker.handle(
    mockReq(
      'POST',
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: REDIRECT_URI,
        client_id: input.clientId,
        code_verifier: input.verifier,
        resource: RESOURCE,
      }).toString(),
    ),
    res,
    '/oauth/token',
  );
  return res;
}

async function issueBrokerTokens(
  upstream: { access: string; refresh: string },
  options: { store?: InMemoryRefreshStore; redeem?: boolean } = {},
): Promise<{
  config: McpHttpConfig;
  store: InMemoryRefreshStore;
  accessToken: string;
  refreshToken: string;
  clientId: string;
  code: string;
  verifier: string;
  broker: ReturnType<typeof createOAuthBroker>;
}> {
  const httpConfig = config();
  const store = options.store ?? new InMemoryRefreshStore();
  const broker = createOAuthBroker(httpConfig, undefined, store);
  const redirectUri = 'http://127.0.0.1:8787/callback';
  const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const registerRes = mockRes();
  await broker.handle(
    mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
    registerRes,
    '/oauth/register',
  );
  const clientId = (registerRes.body as { client_id: string }).client_id;

  const authorized = await authorizeAndApprove(
    broker,
    `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256` +
      `&resource=${encodeURIComponent(RESOURCE)}`,
  );

  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () =>
      upstreamResponse({
        access_token: upstream.access,
        refresh_token: upstream.refresh,
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    ),
  );

  const callbackRes = await completeCallback(broker, authorized);
  const code = new URL(String(callbackRes.headers.Location)).searchParams.get('code');
  if (options.redeem === false) {
    return {
      config: httpConfig,
      store,
      accessToken: '',
      refreshToken: '',
      clientId,
      code: code!,
      verifier,
      broker,
    };
  }

  const tokenRes = await redeemCode(broker, { clientId, code: code!, verifier });
  expect(tokenRes.statusCode).toBe(200);
  const body = tokenRes.body as { access_token: string; refresh_token: string };
  return {
    config: httpConfig,
    store,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    clientId,
    code: code!,
    verifier,
    broker,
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
    fetchMock.mockImplementation(async () =>
      upstreamResponse({
        access_token: 'ld-access-2',
        refresh_token: 'ld-refresh-2',
        expires_in: 1800,
        token_type: 'Bearer',
      }),
    );

    const broker = createOAuthBroker(issued.config, undefined, issued.store);
    const refreshRes = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          client_id: issued.clientId,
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
          client_id: issued.clientId,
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
          client_id: issued.clientId,
          resource: RESOURCE,
        }).toString(),
      ),
      afterReuse,
      '/oauth/token',
    );
    expect(afterReuse.statusCode).toBe(400);
  });

  it('keeps the handle only when Lightdash never received the request', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: refused })),
    );

    const refusedRes = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(refusedRes.status).toBe(503);

    const digest = requireDigest(issued.refreshToken);
    const stored = await issued.store.consume(digest);
    expect(stored.status).toBe('ok');
    if (stored.status !== 'ok') return;
    await issued.store.release(digest);

    const expired = await handleRefreshTokenGrant({
      config: { ...issued.config, oauthRefresh: refreshConfig(60) },
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
      nowMs: stored.record.firstIssuedAtMs + 60_000,
    });
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('invalid_grant');
    expect(expired.body.error_description).toBe('Session expired. Log in again.');
  });

  it.each([
    ['HTTP 503', () => upstreamResponse('unavailable', 503)],
    ['HTTP 429', () => upstreamResponse('slow down', 429)],
    ['malformed success', () => upstreamResponse('{"access_token": 42}')],
  ])('ends the family when the upstream outcome is unknown (%s)', async (_label, response) => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock);

    const first = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(first.status).toBe(400);
    expect(first.body.error_description).toBe('Upstream refresh outcome is unknown. Log in again.');

    // No second exchange with a refresh token Lightdash may already have rotated.
    const retry = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(retry.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('revokes the refresh family when an authorization code is replayed', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockClear();
    const replay = mockRes();
    await issued.broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: issued.code,
          redirect_uri: 'http://127.0.0.1:8787/callback',
          client_id: issued.clientId,
          code_verifier: issued.verifier,
          resource: RESOURCE,
        }).toString(),
      ),
      replay,
      '/oauth/token',
    );
    expect(replay.statusCode).toBe(400);
    expect((replay.body as { error: string }).error).toBe('invalid_grant');

    // RFC 6749 §4.1.2: the refresh family the code produced is revoked.
    const afterReplay = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(afterReplay.status).toBe(400);
    expect(afterReplay.body.error).toBe('invalid_grant');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revokes the family when a code replay races the refresh-store write', async () => {
    let releasePut: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    class SlowStore extends InMemoryRefreshStore {
      override async put(...args: Parameters<InMemoryRefreshStore['put']>): Promise<void> {
        await gate;
        return super.put(...args);
      }
    }
    const store = new SlowStore();
    const flow = await issueBrokerTokens(
      { access: 'ld-access', refresh: 'ld-refresh-1' },
      { store, redeem: false },
    );

    const original = redeemCode(flow.broker, flow);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replay = await redeemCode(flow.broker, flow);
    expect((replay.body as { error: string }).error).toBe('invalid_grant');
    releasePut();

    // The legitimate redemption finishes after the replay: it must not hand out a live family.
    const first = await original;
    expect(first.statusCode).toBe(400);
    expect((first.body as { error: string }).error).toBe('invalid_grant');
    expect(JSON.stringify(first.body)).not.toContain('ldmcpr1');
  });

  it('drops the consumed handle when the broker token cannot be minted', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 0,
          token_type: 'Bearer',
        }),
      ),
    );

    const first = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(first.status).toBe(400);

    const retry = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
      resource: RESOURCE,
    });
    expect(retry.status).toBe(400);
    expect(retry.body.error_description).toBe('Invalid or expired refresh token');
  });

  it('releases the handle on client_id or resource mismatch and requires resource', async () => {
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
      clientId: issued.clientId,
      resource: 'https://mcp.example.com/content-reader/v1/mcp',
    });
    expect(badResource.status).toBe(400);
    expect(badResource.body.error_description).toBe('resource mismatch');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      ),
    );

    const omittedResource = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          client_id: issued.clientId,
        }).toString(),
      ),
      omittedResource,
      '/oauth/token',
    );
    expect(omittedResource.statusCode).toBe(400);
    expect((omittedResource.body as { error: string }).error).toBe('invalid_request');

    const ok = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          client_id: issued.clientId,
          resource: RESOURCE,
        }).toString(),
      ),
      ok,
      '/oauth/token',
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['Cache-Control']).toBe('no-store');
  });

  it('drops the handle when upstream does not return a rotated refresh token', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      ),
    );

    const failed = await handleRefreshTokenGrant({
      config: issued.config,
      refreshStore: issued.store,
      refreshToken: issued.refreshToken,
      clientId: issued.clientId,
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
      clientId: issued.clientId,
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
      clientId: issued.clientId,
      resource: RESOURCE,
      nowMs: extendedAt + 1_000,
    });
    expect(extended.status).toBe(400);
    expect(extended.body.error_description).toBe('Invalid refresh token');
  });
});
