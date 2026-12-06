import { createHash } from 'node:crypto';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { verifyMcpAccessToken } from './mcp-access-token.js';
import { InMemoryOAuthBrokerStore } from './pending-store.js';
import { createOAuthBroker } from './routes.js';
import { createSealedClientCodec } from './sealed-client.js';
import { openSealedRefreshToken, sealRefreshToken } from './sealed-refresh.js';
import {
  authorizeAndApprove,
  completeCallback,
  mockReq,
  mockRes,
  registerReq,
  type MockResponse,
  upstreamResponse,
} from './test-broker-flow.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { OAuthBroker } from './routes.js';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

function httpConfig(maxSessionSeconds = 86_400): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    oauthRefresh: { kind: 'sealed', maxSessionSeconds, accessMaxSeconds: 900 },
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

async function issueTokens(upstreamRefresh = 'ld-refresh-1'): Promise<{
  config: McpHttpConfig;
  refreshToken: string;
  clientId: string;
}> {
  const config = httpConfig();
  const broker = brokerFor(config);
  const redirectUri = 'http://127.0.0.1:8787/callback';
  const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const registerRes = mockRes();
  await broker.handle(registerReq(redirectUri), registerRes, '/oauth/register');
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
        access_token: 'ld-access',
        refresh_token: upstreamRefresh,
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    ),
  );

  const callbackRes = await completeCallback(broker, authorized, 'code=ld-code');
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
  clientId: string,
  extra?: Record<string, string>,
): Promise<MockResponse> {
  const res = mockRes();
  await brokerFor(config).handle(
    mockReq(
      'POST',
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        resource: RESOURCE,
        ...extra,
      }).toString(),
    ),
    res,
    '/oauth/token',
  );
  return res;
}

function networkError(code: string): TypeError {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(code), { code }),
  });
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
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      ),
    );

    const rotated = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.headers['Cache-Control']).toBe('no-store');
    const body = rotated.body as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    // The independent 15-minute access cap wins over the 30-minute upstream lifetime.
    expect(body.expires_in).toBeLessThanOrEqual(900);
    expect(body.expires_in).toBeGreaterThan(890);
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

    const mismatch = await refresh(issued.config, issued.refreshToken, 'someone-else');
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.body).toMatchObject({ error: 'invalid_grant' });

    const expiredConfig = httpConfig(60);
    const stale = sealRefreshToken(expiredConfig, {
      upstreamRefresh: 'ld-refresh-old',
      clientId: issued.clientId,
      resource: RESOURCE,
      firstIssuedAtMs: Date.now() - 120_000,
    });
    const capped = await refresh(expiredConfig, stale, issued.clientId);
    expect(capped.statusCode).toBe(400);
    expect(capped.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Session expired. Log in again.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not revoke a sealed token on invalid_grant: it has no server-side state', async () => {
    const issued = await issueTokens();
    const fetchMock = vi.fn().mockImplementation(async () =>
      upstreamResponse({
        access_token: 'ld-access-2',
        refresh_token: 'ld-refresh-2',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const wrongClient = await refresh(issued.config, issued.refreshToken, 'someone-else');
    expect(wrongClient.body).toMatchObject({ error: 'invalid_grant' });
    // Unlike a store handle, the same sealed token still refreshes for its own client.
    const owner = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(owner.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('retries only when Lightdash provably never received the request', async () => {
    const issued = await issueTokens();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(networkError('ECONNREFUSED'))
      .mockImplementationOnce(async () => upstreamResponse({ error: 'invalid_grant' }, 400))
      .mockImplementationOnce(async () =>
        upstreamResponse({ error: 'temporarily_unavailable' }, 503),
      )
      .mockRejectedValueOnce(networkError('ECONNRESET'))
      .mockImplementationOnce(async () =>
        upstreamResponse({
          access_token: 'ld-access-3',
          refresh_token: 'ld-refresh-3',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const refused = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(refused.statusCode).toBe(503);
    expect(refused.body).toMatchObject({ error: 'temporarily_unavailable' });

    const rejected = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body).toMatchObject({ error: 'invalid_grant' });

    // 5xx and a reset after dispatch are ambiguous: Lightdash may have rotated the token.
    for (let attempt = 0; attempt < 2; attempt++) {
      const ambiguous = await refresh(issued.config, issued.refreshToken, issued.clientId);
      expect(ambiguous.statusCode).toBe(400);
      expect(ambiguous.body).toMatchObject({
        error: 'invalid_grant',
        error_description: 'Upstream refresh outcome is unknown. Log in again.',
      });
    }

    const recovered = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(recovered.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('rejects a non-rotating upstream response', async () => {
    const issued = await issueTokens();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-1',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      ),
    );
    const res = await refresh(issued.config, issued.refreshToken, issued.clientId);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Upstream refresh did not rotate the refresh token',
    });
  });

  it('requires client_id and resource, before calling Lightdash', async () => {
    const issued = await issueTokens();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const noClient = mockRes();
    await brokerFor(issued.config).handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          resource: RESOURCE,
        }).toString(),
      ),
      noClient,
      '/oauth/token',
    );
    expect(noClient.statusCode).toBe(400);
    expect(noClient.body).toMatchObject({ error: 'invalid_request' });

    const noResource = mockRes();
    await brokerFor(issued.config).handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: issued.refreshToken,
          client_id: issued.clientId,
        }).toString(),
      ),
      noResource,
      '/oauth/token',
    );
    expect(noResource.statusCode).toBe(400);
    expect(noResource.body).toMatchObject({ error: 'invalid_request' });

    const otherProfile = await refresh(issued.config, issued.refreshToken, issued.clientId, {
      resource: 'https://mcp.example.com/content-governance/v1/mcp',
    });
    expect(otherProfile.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'resource mismatch',
    });

    const duplicated = mockRes();
    await brokerFor(issued.config).handle(
      mockReq(
        'POST',
        '/oauth/token',
        `grant_type=refresh_token&refresh_token=${encodeURIComponent(issued.refreshToken)}` +
          `&client_id=${encodeURIComponent(issued.clientId)}&client_id=other` +
          `&resource=${encodeURIComponent(RESOURCE)}`,
      ),
      duplicated,
      '/oauth/token',
    );
    expect(duplicated.statusCode).toBe(400);
    expect(duplicated.body).toMatchObject({ error: 'invalid_request' });
    expect(duplicated.headers['Cache-Control']).toBe('no-store');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
