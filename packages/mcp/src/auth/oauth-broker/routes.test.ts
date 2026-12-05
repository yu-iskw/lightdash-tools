import { createHash, randomBytes } from 'node:crypto';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { buildBrokerAuthorizationServerMetadata } from './as-metadata.js';
import { createSealedClientDirectory, InMemoryClientKv } from './client-directory.js';
import {
  buildLightdashAuthorizeUrl,
  exchangeLightdashAuthorizationCode,
} from './lightdash-token.js';
import { verifyMcpAccessToken } from './mcp-access-token.js';
import { InMemoryOAuthBrokerStore } from './pending-store.js';
import { verifyPkce } from './pkce.js';
import { createOAuthBroker } from './routes.js';
import {
  authorizeAndApprove,
  completeCallback,
  mockReq,
  mockRes,
  upstreamResponse,
} from './test-broker-flow.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

function baseConfig(overrides: Partial<McpHttpConfig> = {}): McpHttpConfig {
  return makeTestMcpHttpConfig({
    host: '0.0.0.0',
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    maxBodyBytes: 1024 * 1024,
    requiredScopes: [],
    scopesSupported: [],
    tokenValidationCacheTtlMs: 10_000,
    ...overrides,
  });
}

function authorizeUrl(clientId: string, redirectUri: string, challenge: string): string {
  return (
    `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256` +
    `&resource=${encodeURIComponent(RESOURCE)}`
  );
}

describe('oauth broker helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds downstream Lightdash authorize URL without MCP resource/scope passthrough', () => {
    const url = buildLightdashAuthorizeUrl(baseConfig(), { state: 'broker-state' });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      'https://app.lightdash.cloud/api/v1/oauth/authorize',
    );
    expect(parsed.searchParams.get('client_id')).toBe('ld-client');
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://mcp.example.com/oauth/callback');
    expect(parsed.searchParams.get('state')).toBe('broker-state');
    expect(parsed.searchParams.get('code_challenge')).toBeNull();
    expect(parsed.searchParams.get('resource')).toBeNull();
    expect(parsed.searchParams.get('scope')).toBeNull();
  });

  it('publishes AS metadata pointing at broker endpoints', () => {
    const metadata = buildBrokerAuthorizationServerMetadata(
      baseConfig(),
      'https://mcp.example.com',
    );
    expect(metadata.issuer).toBe('https://mcp.example.com');
    expect(metadata.authorization_endpoint).toBe('https://mcp.example.com/oauth/authorize');
    expect(metadata.token_endpoint).toBe('https://mcp.example.com/oauth/token');
    expect(metadata.registration_endpoint).toBe('https://mcp.example.com/oauth/register');
    expect(metadata.grant_types_supported).toEqual(['authorization_code']);
  });

  it('moves token and DCR onto an extra invoke origin while issuer stays public', () => {
    const metadata = buildBrokerAuthorizationServerMetadata(
      baseConfig(),
      'http://mcp.ilb.internal',
    );
    expect(metadata.issuer).toBe('https://mcp.example.com');
    expect(metadata.authorization_endpoint).toBe('https://mcp.example.com/oauth/authorize');
    expect(metadata.token_endpoint).toBe('http://mcp.ilb.internal/oauth/token');
    expect(metadata.registration_endpoint).toBe('http://mcp.ilb.internal/oauth/register');
  });

  it('serves host-aware AS metadata when Host matches an extra invoke origin', async () => {
    const broker = createOAuthBroker(
      baseConfig({ invokeOrigins: [new URL('http://mcp.ilb.internal')] }),
    );
    const res = mockRes();
    await broker.handle(
      mockReq('GET', '/.well-known/oauth-authorization-server', undefined, undefined, {
        host: 'mcp.ilb.internal',
        'x-forwarded-proto': 'http',
      }),
      res,
      '/.well-known/oauth-authorization-server',
    );
    expect(res.statusCode).toBe(200);
    const body = res.body as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    expect(body.issuer).toBe('https://mcp.example.com');
    expect(body.authorization_endpoint).toBe('https://mcp.example.com/oauth/authorize');
    expect(body.token_endpoint).toBe('http://mcp.ilb.internal/oauth/token');
    expect(body.registration_endpoint).toBe('http://mcp.ilb.internal/oauth/register');
  });

  it('verifies S256 PKCE and rejects PLAIN', () => {
    const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(verifyPkce(verifier, challenge, 'S256')).toBe(true);
    expect(verifyPkce('wrong', challenge, 'S256')).toBe(false);
    expect(verifyPkce(verifier, verifier, 'PLAIN')).toBe(false);
    expect(verifyPkce(undefined, challenge, 'S256')).toBe(false);
  });

  it('issues and consumes one-time broker codes without refresh tokens', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const request = {
      clientId: 'client-a',
      redirectUri: 'http://127.0.0.1:9999/callback',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      resource: RESOURCE,
      browserBindingDigest: 'digest',
    };
    const pending = await store.createPending(request);
    expect(pending).toBeDefined();
    const taken = await store.takePending(pending!.brokerState, () => true);
    expect(taken.status === 'ok' && taken.value.clientId).toBe('client-a');
    expect((await store.takePending(pending!.brokerState, () => true)).status).toBe('missing');

    const pending2 = await store.createPending(request);
    const issued = await store.issueCode(pending2!, { accessToken: 'atok' });
    expect(issued).toBeDefined();
    expect(issued).not.toHaveProperty('refreshToken');
    const redeemed = await store.takeCode(issued!.code, () => true);
    expect(redeemed.status === 'ok' && redeemed.value.accessToken).toBe('atok');
    expect(redeemed.status === 'ok' && redeemed.value.resource).toBe(RESOURCE);
    expect((await store.takeCode(issued!.code, () => true)).status).toBe('replayed');
  });

  it('keeps pending state when the browser binding check fails', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const pending = await store.createPending({
      clientId: 'client-a',
      redirectUri: 'http://127.0.0.1:9999/callback',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      resource: RESOURCE,
      browserBindingDigest: 'digest',
    });
    expect((await store.takePending(pending!.brokerState, () => false)).status).toBe('rejected');
    expect((await store.takePending(pending!.brokerState, () => true)).status).toBe('ok');
  });

  it('registers clients and binds exact redirect URIs', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const registered = await store.registerClient(['http://127.0.0.1:8787/callback']);
    expect(registered).toBeDefined();
    expect(
      await store.isRedirectAllowedForClient(
        registered!.clientId,
        'http://127.0.0.1:8787/callback',
      ),
    ).toBe(true);
    expect(
      await store.isRedirectAllowedForClient(
        registered!.clientId,
        'https://attacker.example/callback',
      ),
    ).toBe(false);
    expect(
      await store.isRedirectAllowedForClient('unknown', 'http://127.0.0.1:8787/callback'),
    ).toBe(false);
  });

  it('validates PKCE before consuming so a failed attempt does not burn the code', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const pending = await store.createPending({
      clientId: 'client-a',
      redirectUri: 'http://localhost:8787/callback',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      resource: RESOURCE,
      browserBindingDigest: 'digest',
    });
    const issued = await store.issueCode(pending!, { accessToken: 'atok' });

    const wrong = await store.takeCode(issued!.code, (code) =>
      verifyPkce('wrong-verifier', code.codeChallenge, code.codeChallengeMethod),
    );
    expect(wrong.status).toBe('rejected');
    expect((await store.getCode(issued!.code))?.accessToken).toBe('atok');

    const right = await store.takeCode(issued!.code, (code) =>
      verifyPkce(verifier, code.codeChallenge, code.codeChallengeMethod),
    );
    expect(right.status).toBe('ok');
    expect((await store.takeCode(issued!.code, () => true)).status).toBe('replayed');
  });

  it('forwards Proxy-Authorization on Lightdash token exchange when configured', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(async () =>
        upstreamResponse({ access_token: 'ld-access', expires_in: 3600 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await exchangeLightdashAuthorizationCode(
      baseConfig({ proxyAuthorization: new SecretString('Bearer proxy-token') }),
      'upstream-code',
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['Proxy-Authorization']).toBe('Bearer proxy-token');
  });
});

describe('oauth broker DCR + authorize binding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers a unique client_id and allows authorize only for that redirect_uri', async () => {
    const broker = createOAuthBroker(baseConfig());
    const redirectUri = 'http://127.0.0.1:8787/callback';

    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    expect(registerRes.statusCode).toBe(201);
    const registered = registerRes.body as { client_id: string; redirect_uris: string[] };
    expect(registered.client_id).toBeTruthy();
    expect(registered.client_id).not.toBe('mcp-public-client');
    expect(registered.redirect_uris).toEqual([redirectUri]);

    const challenge = createHash('sha256').update('verifier').digest('base64url');
    const okResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(registered.client_id, redirectUri, challenge),
    );
    const okRes = okResFlow.res;
    expect(okRes.statusCode).toBe(302);
    const upstream = new URL(String(okRes.headers.Location));
    expect(upstream.pathname).toContain('/api/v1/oauth/authorize');
    expect(upstream.searchParams.get('resource')).toBeNull();

    const badResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(registered.client_id, 'https://attacker.example/cb', challenge),
    );
    const badRes = badResFlow.res;
    expect(badRes.statusCode).toBe(400);
    expect((badRes.body as { error: string }).error).toBe('invalid_request');
  });

  it('rejects authorize without prior DCR', async () => {
    const broker = createOAuthBroker(baseConfig());
    const challenge = createHash('sha256').update('verifier').digest('base64url');
    const resFlow = await authorizeAndApprove(
      broker,
      authorizeUrl('unknown', 'https://app.example/cb', challenge),
    );
    const res = resFlow.res;
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string }).error).toBe('invalid_client');
  });

  it('requires a valid enabled MCP resource at authorize', async () => {
    const broker = createOAuthBroker(baseConfig());
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };
    const challenge = createHash('sha256').update('verifier').digest('base64url');

    const missingResFlow = await authorizeAndApprove(
      broker,
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    const missingRes = missingResFlow.res;
    expect(missingRes.statusCode).toBe(400);
    expect((missingRes.body as { error: string }).error).toBe('invalid_request');

    const wrongResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge).replace(
        encodeURIComponent(RESOURCE),
        encodeURIComponent('https://attacker.example/mcp'),
      ),
    );
    const wrongRes = wrongResFlow.res;
    expect(wrongRes.statusCode).toBe(400);
    expect((wrongRes.body as { error: string }).error).toBe('invalid_target');
  });

  it('accepts an extra invoke-origin profile resource at authorize', async () => {
    const invokeResource = 'http://mcp.ilb.internal/semantic-layer/v1/mcp';
    const broker = createOAuthBroker(
      baseConfig({ invokeOrigins: [new URL('http://mcp.ilb.internal')] }),
    );
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };
    const challenge = createHash('sha256').update('verifier').digest('base64url');

    const authorizeResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge).replace(
        encodeURIComponent(RESOURCE),
        encodeURIComponent(invokeResource),
      ),
    );
    const authorizeRes = authorizeResFlow.res;
    expect(authorizeRes.statusCode).toBe(302);
    expect(String(authorizeRes.headers.Location)).toContain('/api/v1/oauth/authorize');
  });

  it('accepts a public profile resource when PUBLIC_URL includes a default port', async () => {
    const broker = createOAuthBroker(baseConfig({ publicUrl: 'https://mcp.example.com:443' }));
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };
    const challenge = createHash('sha256').update('verifier').digest('base64url');

    const authorizeResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge),
    );
    const authorizeRes = authorizeResFlow.res;
    expect(authorizeRes.statusCode).toBe(302);
  });

  it('accepts an extra invoke-origin resource that includes a default port', async () => {
    const invokeResource = 'http://mcp.ilb.internal:80/semantic-layer/v1/mcp';
    const broker = createOAuthBroker(
      baseConfig({ invokeOrigins: [new URL('http://mcp.ilb.internal')] }),
    );
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };
    const challenge = createHash('sha256').update('verifier').digest('base64url');

    const authorizeResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge).replace(
        encodeURIComponent(RESOURCE),
        encodeURIComponent(invokeResource),
      ),
    );
    const authorizeRes = authorizeResFlow.res;
    expect(authorizeRes.statusCode).toBe(302);
  });

  it('mints a portless audience when authorize and token use a default-port invoke resource', async () => {
    const portedResource = 'http://mcp.ilb.internal:80/semantic-layer/v1/mcp';
    const canonicalResource = 'http://mcp.ilb.internal/semantic-layer/v1/mcp';
    const config = baseConfig({ invokeOrigins: [new URL('http://mcp.ilb.internal')] });
    const broker = createOAuthBroker(config);
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };

    const authorizeResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge).replace(
        encodeURIComponent(RESOURCE),
        encodeURIComponent(portedResource),
      ),
    );
    const authorizeRes = authorizeResFlow.res;
    expect(authorizeRes.statusCode).toBe(302);
    const ldAuthorize = new URL(String(authorizeRes.headers.Location));
    const brokerState = ldAuthorize.searchParams.get('state');
    expect(brokerState).toBeTruthy();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access',
          refresh_token: 'ld-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp:read',
        }),
      ),
    );

    const callbackRes = await completeCallback(broker, authorizeResFlow, 'code=ld-code');
    expect(callbackRes.statusCode).toBe(302);
    const callbackLocation = new URL(String(callbackRes.headers.Location));
    const code = callbackLocation.searchParams.get('code');
    expect(code).toBeTruthy();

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
          resource: portedResource,
        }).toString(),
      ),
      tokenRes,
      '/oauth/token',
    );

    expect(tokenRes.statusCode).toBe(200);
    const body = tokenRes.body as { access_token: string };
    expect(String(body.access_token)).toMatch(/^ldmcp1\./);
    expect(verifyMcpAccessToken(config, body.access_token, portedResource)).toBeUndefined();
    expect(verifyMcpAccessToken(config, body.access_token, canonicalResource)).toMatchObject({
      resource: canonicalResource,
    });
  });

  it('returns an MCP-issued resource-bound token and never exposes Lightdash tokens', async () => {
    const config = baseConfig();
    const broker = createOAuthBroker(config);
    const redirectUri = 'http://127.0.0.1:8787/callback';
    const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    const { client_id: clientId } = registerRes.body as { client_id: string };

    const authorizeResFlow = await authorizeAndApprove(
      broker,
      authorizeUrl(clientId, redirectUri, challenge),
    );
    const authorizeRes = authorizeResFlow.res;
    const ldAuthorize = new URL(String(authorizeRes.headers.Location));
    const brokerState = ldAuthorize.searchParams.get('state');
    expect(brokerState).toBeTruthy();
    expect(ldAuthorize.searchParams.get('resource')).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        upstreamResponse({
          access_token: 'ld-access',
          refresh_token: 'ld-refresh-should-not-leak',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'lightdash-upstream-scope-must-not-become-mcp-scope',
        }),
      ),
    );

    const callbackRes = await completeCallback(broker, authorizeResFlow);
    expect(callbackRes.statusCode).toBe(302);
    const clientRedirect = new URL(String(callbackRes.headers.Location));
    const brokerCode = clientRedirect.searchParams.get('code');
    expect(brokerCode).toBeTruthy();

    const tokenRes = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: brokerCode!,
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
    const tokenBody = tokenRes.body as Record<string, unknown>;
    expect(tokenBody.access_token).not.toBe('ld-access');
    expect(String(tokenBody.access_token)).toMatch(/^ldmcp1\./);
    expect(String(tokenBody.access_token)).not.toContain('ld-access');
    expect(tokenBody).not.toHaveProperty('refresh_token');
    expect(tokenBody.scope).toBeUndefined();

    const decrypted = verifyMcpAccessToken(config, String(tokenBody.access_token), RESOURCE);
    expect(decrypted).toMatchObject({
      lightdashAccessToken: 'ld-access',
      clientId,
      resource: RESOURCE,
    });
  });

  it('binds the token request to the same resource as the authorization request', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const verifier = 'test-verifier-value-1234567890-abcdefghijklmnop';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const pending = await store.createPending({
      clientId: 'client-a',
      redirectUri: 'http://127.0.0.1:8787/callback',
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      resource: RESOURCE,
      browserBindingDigest: 'digest',
    });
    const issued = await store.issueCode(pending!, { accessToken: 'ld-access', expiresIn: 3600 });
    const broker = createOAuthBroker(
      baseConfig({
        oauthClientPolicy: {
          dynamicRegistration: true,
          consent: 'required',
          managedClients: [
            {
              clientId: 'client-a',
              clientName: 'Client A',
              redirectUris: ['http://127.0.0.1:8787/callback'],
            },
          ],
        },
      }),
      store,
    );

    const res = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: issued!.code,
          redirect_uri: pending!.redirectUri,
          client_id: pending!.clientId,
          code_verifier: verifier,
          resource: 'https://mcp.example.com/content-governance/v1/mcp',
        }).toString(),
      ),
      res,
      '/oauth/token',
    );
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string; error_description: string }).error).toBe('invalid_grant');
    // Missing and mismatched codes look the same to the caller.
    expect((res.body as { error_description: string }).error_description).toBe(
      'Invalid or expired code',
    );
    expect(await store.getCode(issued!.code)).toBeDefined();
  });
});

describe('oauth broker client directory', () => {
  const redirectUri = 'http://127.0.0.1:8787/callback';

  async function register(broker: ReturnType<typeof createOAuthBroker>): Promise<string> {
    const registerRes = mockRes();
    await broker.handle(
      mockReq('POST', '/oauth/register', `redirect_uris=${encodeURIComponent(redirectUri)}`),
      registerRes,
      '/oauth/register',
    );
    expect(registerRes.statusCode).toBe(201);
    return (registerRes.body as { client_id: string }).client_id;
  }

  function authorize(broker: ReturnType<typeof createOAuthBroker>, clientId: string) {
    const challenge = createHash('sha256').update('verifier').digest('base64url');
    const res = mockRes();
    const pending = broker.handle(
      mockReq('GET', authorizeUrl(clientId, redirectUri, challenge)),
      res,
      '/oauth/authorize',
    );
    return pending.then(() => res);
  }

  it('authorizes a client after process memory is gone when the directory has the row', async () => {
    const directory = createSealedClientDirectory(new InMemoryClientKv(), { key: randomBytes(32) });
    const first = createOAuthBroker(
      baseConfig(),
      new InMemoryOAuthBrokerStore({ clientDirectory: directory }),
    );
    const clientId = await register(first);
    const restarted = createOAuthBroker(
      baseConfig(),
      new InMemoryOAuthBrokerStore({ clientDirectory: directory }),
    );

    const res = await authorize(restarted, clientId);
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toContain('text/html');
  });

  it('rejects a tampered redirect row and deletes it', async () => {
    const kv = new InMemoryClientKv();
    const directory = createSealedClientDirectory(kv, { key: randomBytes(32) });
    const first = createOAuthBroker(
      baseConfig(),
      new InMemoryOAuthBrokerStore({ clientDirectory: directory }),
    );
    const clientId = await register(first);
    const [digest, raw] = [...kv.rows.entries()][0]!;
    const blob = JSON.parse(raw) as { redirectUris: string[]; sealed: string; createdAt: number };
    blob.redirectUris = ['https://attacker.example/cb'];
    kv.rows.set(digest, JSON.stringify(blob));

    const restarted = createOAuthBroker(
      baseConfig(),
      new InMemoryOAuthBrokerStore({ clientDirectory: directory }),
    );
    const res = await authorize(restarted, clientId);
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string }).error).toBe('invalid_client');
    expect(kv.rows.size).toBe(0);
  });

  it('rejects a saved client id when the store is unset', async () => {
    const first = createOAuthBroker(baseConfig(), new InMemoryOAuthBrokerStore());
    const clientId = await register(first);
    const restarted = createOAuthBroker(baseConfig(), new InMemoryOAuthBrokerStore());

    const res = await authorize(restarted, clientId);
    expect(res.statusCode).toBe(400);
    expect((res.body as { error: string }).error).toBe('invalid_client');
  });
});
