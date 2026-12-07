import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeStoreKey } from '../../config/oauth-store-key.js';
import { requirePublicUrl } from '../../config/public-url.js';
import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { decodeGrantToken } from './grant-token.js';
import { verifyMcpAccessToken } from './mcp-access-token.js';
import { s256Challenge } from './pkce.js';
import { handleRefreshTokenGrant } from './refresh-grant.js';
import { InMemoryRefreshStore } from './refresh-store.js';
import { createOAuthBroker } from './routes.js';
import {
  authorizeAndApprove,
  completeCallback,
  mockReq,
  mockRes,
  registerReq,
  upstreamResponse,
} from './test-broker-flow.js';

import type { McpHttpConfig, OAuthRefreshConfig } from '../../config/load-mcp-config.js';
import type { OAuthClientPolicy } from '../../config/oauth-client-policy.js';
import type { RefreshGrant } from './refresh-grant-state.js';

const allowAll = (): boolean => true;

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';
const DAY_MS = 86_400_000;
const STORE_KEY = Buffer.alloc(32, 5).toString('base64');
const WRONG_BINDING = 'Refresh token does not match this client or resource';

function refreshConfig(maxSessionSeconds = 86_400): OAuthRefreshConfig {
  return {
    kind: 'postgres',
    key: new SecretString(STORE_KEY),
    maxSessionSeconds,
    accessMaxSeconds: 900,
    postgresUrl: new SecretString('postgres://refresh-flow.invalid/oauth'),
  };
}

function config(policy?: OAuthClientPolicy): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    oauthRefresh: refreshConfig(),
    requiredScopes: [],
    scopesSupported: [],
    ...(policy ? { oauthClientPolicy: policy } : {}),
  });
}

const REDIRECT_URI = 'http://127.0.0.1:8787/callback';

async function redeemCode(
  broker: ReturnType<typeof createOAuthBroker>,
  input: { clientId: string; code: string; verifier: string },
  extra: Record<string, string> = {},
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
        ...extra,
      }).toString(),
    ),
    res,
    '/oauth/token',
  );
  return res;
}

/** Registers (unless managed), approves consent and completes the Lightdash callback. */
async function approvedCode(
  upstreamBody: Record<string, unknown>,
  options: { policy?: OAuthClientPolicy; managedClientId?: string } = {},
): Promise<{
  config: McpHttpConfig;
  store: InMemoryRefreshStore;
  broker: ReturnType<typeof createOAuthBroker>;
  clientId: string;
  code: string;
  verifier: string;
}> {
  const httpConfig = config(options.policy);
  const store = new InMemoryRefreshStore();
  const broker = createOAuthBroker(httpConfig, undefined, store);
  const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';

  let clientId = options.managedClientId;
  if (clientId === undefined) {
    const registerRes = mockRes();
    await broker.handle(registerReq(REDIRECT_URI), registerRes, '/oauth/register');
    clientId = (registerRes.body as { client_id: string }).client_id;
  }

  const authorized = await authorizeAndApprove(
    broker,
    `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
      `&code_challenge=${encodeURIComponent(s256Challenge(verifier))}&code_challenge_method=S256` +
      `&resource=${encodeURIComponent(RESOURCE)}`,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => upstreamResponse(upstreamBody)),
  );
  const callbackRes = await completeCallback(broker, authorized);
  const code = new URL(String(callbackRes.headers.Location)).searchParams.get('code')!;
  return { config: httpConfig, store, broker, clientId, code, verifier };
}

async function issueBrokerTokens(
  upstream: { access: string; refresh: string },
  options: { policy?: OAuthClientPolicy; managedClientId?: string } = {},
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
  const flow = await approvedCode(
    {
      access_token: upstream.access,
      refresh_token: upstream.refresh,
      expires_in: 3600,
      token_type: 'Bearer',
    },
    options,
  );
  const tokenRes = await redeemCode(flow.broker, flow);
  expect(tokenRes.statusCode).toBe(200);
  const body = tokenRes.body as { access_token: string; refresh_token: string };
  return { ...flow, accessToken: body.access_token, refreshToken: body.refresh_token };
}

type Issued = Awaited<ReturnType<typeof issueBrokerTokens>>;

/** The grant id is only inside the encrypted token, so tests decode it with the store key. */
function grantIdOf(issued: Issued): string {
  return decodeGrantToken(
    decodeStoreKey(STORE_KEY),
    issued.refreshToken,
    requirePublicUrl(issued.config, 'test'),
  ).grantId;
}

/** Rewrites the stored grant directly, as a database write would. */
async function tamper(
  issued: Issued,
  mutate: (grant: RefreshGrant) => RefreshGrant,
): Promise<void> {
  await issued.store.transact(grantIdOf(issued), (current) => {
    if (current === undefined) throw new Error('no grant to tamper with');
    return { update: { kind: 'put', grant: mutate(current) }, result: undefined };
  });
}

function refreshWithToken(issued: Issued, refreshToken: string, nowMs?: number) {
  return handleRefreshTokenGrant({
    clientAdmitted: allowAll,
    config: issued.config,
    refreshStore: issued.store,
    refreshToken,
    clientId: issued.clientId,
    resource: RESOURCE,
    ...(nowMs === undefined ? {} : { nowMs }),
  });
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

    // The first generation is spent: presenting it again is reuse and ends the grant.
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

  it('keeps the grant when Lightdash never received the request', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: refused })),
    );

    const refusedRes = await refreshWithToken(issued, issued.refreshToken);
    expect(refusedRes.status).toBe(503);
    expect(refusedRes.body.error_description).toBe('Upstream token refresh is unavailable');

    // Nothing reached Lightdash, so the same token still works.
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async () =>
          upstreamResponse({ access_token: 'ld-access-2', expires_in: 1800, token_type: 'Bearer' }),
        ),
    );
    const retried = await refreshWithToken(issued, issued.refreshToken);
    expect(retried.status).toBe(200);
  });

  it('ends the session once the session cap has passed', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const expired = await refreshWithToken(issued, issued.refreshToken, Date.now() + 2 * DAY_MS);
    expect(expired.status).toBe(400);
    expect(expired.body.error_description).toBe('Session expired. Log in again.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a replayed code without ending the session it minted', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const replay = await redeemCode(issued.broker, issued);
    expect(replay.statusCode).toBe(400);
    expect(replay.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Invalid or expired code',
    });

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
    const refreshed = await refreshWithToken(issued, issued.refreshToken);
    expect(refreshed.status).toBe(200);
  });

  it('drops the grant when the broker token cannot be minted', async () => {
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

    const first = await refreshWithToken(issued, issued.refreshToken);
    expect(first.status).toBe(400);

    const retry = await refreshWithToken(issued, issued.refreshToken);
    expect(retry.status).toBe(400);
    expect(retry.body.error_description).toBe('Invalid or expired refresh token');
  });

  it.each([
    ['HTTP 503', () => upstreamResponse('unavailable', 503)],
    ['HTTP 429', () => upstreamResponse('slow down', 429)],
    ['malformed success', () => upstreamResponse('{"access_token": 42}')],
  ])('ends the grant when the upstream outcome is unknown (%s)', async (_label, response) => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock);

    const first = await refreshWithToken(issued, issued.refreshToken);
    expect(first.status).toBe(400);
    expect(first.body.error_description).toBe('Upstream refresh outcome is unknown. Log in again.');

    // No second exchange with a refresh token Lightdash may already have rotated.
    const retry = await refreshWithToken(issued, issued.refreshToken);
    expect(retry.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['client_id', { clientId: 'other-client', resource: RESOURCE }],
    [
      'resource',
      { clientId: undefined, resource: 'https://mcp.example.com/content-reader/v1/mcp' },
    ],
  ])(
    'leaves the grant unchanged when a refresh presents the wrong %s',
    async (_label, presented) => {
      const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
      const fetchMock = vi
        .fn()
        .mockImplementation(async () =>
          upstreamResponse({ access_token: 'ld-access-2', expires_in: 1800, token_type: 'Bearer' }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const wrong = await handleRefreshTokenGrant({
        clientAdmitted: allowAll,
        config: issued.config,
        refreshStore: issued.store,
        refreshToken: issued.refreshToken,
        clientId: presented.clientId ?? issued.clientId,
        resource: presented.resource,
      });
      expect(wrong).toEqual({
        status: 400,
        body: { error: 'invalid_grant', error_description: WRONG_BINDING },
      });
      expect(fetchMock).not.toHaveBeenCalled();

      // The rightful client still holds a usable grant.
      const owner = await refreshWithToken(issued, issued.refreshToken);
      expect(owner.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a refresh without resource, or with a scope, before touching the grant', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const broker = createOAuthBroker(issued.config, undefined, issued.store);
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

    const post = async (params: Record<string, string>) => {
      const res = mockRes();
      await broker.handle(
        mockReq(
          'POST',
          '/oauth/token',
          new URLSearchParams({ grant_type: 'refresh_token', ...params }).toString(),
        ),
        res,
        '/oauth/token',
      );
      return res;
    };

    const omitted = await post({ refresh_token: issued.refreshToken, client_id: issued.clientId });
    expect(omitted.statusCode).toBe(400);
    expect((omitted.body as { error: string }).error).toBe('invalid_request');

    const scoped = await post({
      refresh_token: issued.refreshToken,
      client_id: issued.clientId,
      resource: RESOURCE,
      scope: 'mcp:read',
    });
    expect(scoped.statusCode).toBe(400);
    expect((scoped.body as { error: string }).error).toBe('invalid_scope');

    const ok = await post({
      refresh_token: issued.refreshToken,
      client_id: issued.clientId,
      resource: RESOURCE,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['Cache-Control']).toBe('no-store');
  });

  it('keeps the upstream refresh token when Lightdash omits a new one (RFC 6749 §6)', async () => {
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

    const first = await refreshWithToken(issued, issued.refreshToken);
    expect(first.status).toBe(200);
    const next = (first.body as { refresh_token: string }).refresh_token;
    expect(next).not.toBe(issued.refreshToken);

    const second = await refreshWithToken(issued, next);
    expect(second.status).toBe(200);
    const fetchMock = vi.mocked(fetch);
    const calls = fetchMock.mock.calls;
    const sent = new URLSearchParams(String(calls[calls.length - 1][1]!.body));
    expect(sent.get('refresh_token')).toBe('ld-refresh-1');
  });

  it('ends a grant whose stored credential was replaced', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await tamper(issued, (grant) => ({ ...grant, encryptedRefreshToken: 'not-a-ciphertext' }));

    const forged = await refreshWithToken(issued, issued.refreshToken);
    expect(forged.status).toBe(400);
    expect(forged.body.error_description).toBe('Invalid refresh token');
    expect(fetchMock).not.toHaveBeenCalled();

    const after = await refreshWithToken(issued, issued.refreshToken);
    expect(after.body.error_description).toBe('Invalid or expired refresh token');
  });

  it('rejects a stored session end that was extended', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    let originalEnd = 0;
    await tamper(issued, (grant) => {
      originalEnd = grant.expiresAtMs;
      return {
        ...grant,
        expiresAtMs: grant.expiresAtMs + DAY_MS,
        idleExpiresAtMs: grant.idleExpiresAtMs + DAY_MS,
      };
    });

    // The row now claims more time, but the credential is bound to the original end.
    const extended = await refreshWithToken(issued, issued.refreshToken, originalEnd + 1_000);
    expect(extended.status).toBe(400);
    expect(extended.body.error_description).toBe('Invalid refresh token');
  });
});

describe('refresh follows the current client policy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const managed = {
    clientId: 'claude-code',
    clientName: 'Claude Code',
    redirectUris: [REDIRECT_URI],
  };

  async function refreshWith(policy: OAuthClientPolicy, issued: Issued) {
    const broker = createOAuthBroker(config(policy), undefined, issued.store);
    const res = mockRes();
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
      res,
      '/oauth/token',
    );
    return res;
  }

  it('stops a removed managed client from renewing even with dynamic registration on', async () => {
    const issued = await issueBrokerTokens(
      { access: 'ld-access', refresh: 'ld-refresh-1' },
      {
        policy: { dynamicRegistration: true, managedClients: [managed] },
        managedClientId: 'claude-code',
      },
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await refreshWith({ dynamicRegistration: true, managedClients: [] }, issued);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_grant' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops a dynamic client from renewing once dynamic registration is off', async () => {
    const issued = await issueBrokerTokens({ access: 'ld-access', refresh: 'ld-refresh-1' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await refreshWith(
      { dynamicRegistration: false, managedClients: [managed] },
      issued,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_grant' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps renewing a managed client that is still configured', async () => {
    const policy = { dynamicRegistration: false, managedClients: [managed] };
    const issued = await issueBrokerTokens(
      { access: 'ld-access', refresh: 'ld-refresh-1' },
      { policy, managedClientId: 'claude-code' },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        upstreamResponse({
          access_token: 'ld-access-2',
          refresh_token: 'ld-refresh-2',
          expires_in: 1800,
          token_type: 'Bearer',
        }),
      ),
    );

    const res = await refreshWith(policy, issued);
    expect(res.statusCode).toBe(200);
  });
});

describe('authorization code exchange', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ignores a scope parameter, which RFC 6749 §4.1.3 does not define (§3.2)', async () => {
    const flow = await approvedCode({
      access_token: 'ld-access',
      refresh_token: 'ld-refresh-1',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    const res = await redeemCode(flow.broker, flow, { scope: 'mcp:write' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toHaveProperty('scope');
  });

  it('stores no refresh grant when the access token cannot be issued', async () => {
    const flow = await approvedCode({
      access_token: 'ld-access',
      refresh_token: 'ld-refresh-1',
      expires_in: 1,
      token_type: 'Bearer',
    });
    const insert = vi.spyOn(flow.store, 'insert');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);

    const res = await redeemCode(flow.broker, flow);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_grant' });
    expect(insert).not.toHaveBeenCalled();
  });
});
