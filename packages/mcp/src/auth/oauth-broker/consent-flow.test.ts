import { createHash } from 'node:crypto';

import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { escapeHtml, isSameOriginPost, renderConsentPage } from './consent.js';
import { createOAuthBroker } from './routes.js';
import {
  authorizeAndApprove,
  completeCallback,
  consentIdFrom,
  cookieHeaderFrom,
  mockReq,
  mockRes,
  registerReq,
  setCookies,
  TEST_ISSUER_ORIGIN,
  type MockResponse,
  upstreamResponse,
} from './test-broker-flow.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { OAuthClientPolicy } from '../../config/oauth-client-policy.js';
import type { OAuthBroker } from './routes.js';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';
const VERIFIER = 'consent-flow-verifier-0123456789-abcdefghijklmnop';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const LOOPBACK = 'http://127.0.0.1:8787/callback';

function config(policy?: OAuthClientPolicy): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
    requiredScopes: [],
    scopesSupported: [],
    ...(policy ? { oauthClientPolicy: policy } : {}),
  });
}

const MANAGED_ONLY: OAuthClientPolicy = {
  dynamicRegistration: false,
  managedClients: [
    { clientId: 'claude-code', clientName: 'Claude Code', redirectUris: [LOOPBACK] },
  ],
};

function authorizeUrl(clientId: string, redirectUri = LOOPBACK, extra = ''): string {
  return (
    `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&code_challenge=${CHALLENGE}&code_challenge_method=S256` +
    `&resource=${encodeURIComponent(RESOURCE)}&state=client-state${extra}`
  );
}

async function register(broker: OAuthBroker, redirectUri = LOOPBACK): Promise<string> {
  const res = mockRes();
  await broker.handle(registerReq(redirectUri), res, '/oauth/register');
  expect(res.statusCode).toBe(201);
  return (res.body as { client_id: string }).client_id;
}

async function get(broker: OAuthBroker, url: string): Promise<MockResponse> {
  const res = mockRes();
  await broker.handle(mockReq('GET', url), res, url.split('?')[0]!);
  return res;
}

async function postConsent(
  broker: OAuthBroker,
  body: string,
  headers: Record<string, string>,
): Promise<MockResponse> {
  const res = mockRes();
  await broker.handle(
    mockReq('POST', '/oauth/authorize', body, 'application/x-www-form-urlencoded', headers),
    res,
    '/oauth/authorize',
  );
  return res;
}

function location(res: MockResponse): URL {
  return new URL(String(res.headers.Location));
}

describe('broker consent (default policy: open DCR, consent required)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('answers authorize with a hardened consent page instead of redirecting to Lightdash', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);

    const page = await get(broker, authorizeUrl(clientId));
    expect(page.statusCode).toBe(200);
    expect(page.headers.Location).toBeUndefined();
    expect(page.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(page.headers['Cache-Control']).toBe('no-store');
    expect(page.headers['X-Frame-Options']).toBe('DENY');
    expect(page.headers['Referrer-Policy']).toBe('same-origin');
    expect(page.headers['X-Content-Type-Options']).toBe('nosniff');
    const csp = String(page.headers['Content-Security-Policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.text).not.toContain('<script');
    expect(page.text).toContain('An unverified application');
    expect(page.text).toContain(LOOPBACK);
    expect(page.text).toContain(RESOURCE);

    const [cookie] = setCookies(page);
    expect(cookie).toMatch(/^__Host-ldmcp-consent-[0-9a-f]{16}=/);
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toContain('Domain=');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an approval without the consent cookie and keeps the consent usable', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const page = await get(broker, authorizeUrl(clientId));
    const consentId = consentIdFrom(page.text)!;
    const body = `consent_id=${encodeURIComponent(consentId)}&decision=approve`;

    // Confused deputy: a victim's browser POSTs with an attacker's consent id but no cookie.
    const forged = await postConsent(broker, body, { origin: TEST_ISSUER_ORIGIN });
    expect(forged.statusCode).toBe(400);
    expect(forged.headers.Location).toBeUndefined();

    const approved = await postConsent(broker, body, {
      origin: TEST_ISSUER_ORIGIN,
      cookie: cookieHeaderFrom(page),
    });
    expect(approved.statusCode).toBe(302);
    expect(location(approved).origin).toBe('https://app.lightdash.cloud');
    const cookies = setCookies(approved);
    expect(cookies.some((c) => /^__Host-ldmcp-consent-[0-9a-f]{16}=;/.test(c))).toBe(true);
    expect(cookies.some((c) => /^__Host-ldmcp-auth-[0-9a-f]{16}=[^;]+;/.test(c))).toBe(true);

    const replay = await postConsent(broker, body, {
      origin: TEST_ISSUER_ORIGIN,
      cookie: cookieHeaderFrom(page),
    });
    expect(replay.statusCode).toBe(400);
  });

  it('rejects cross-origin and cross-site approval posts', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const page = await get(broker, authorizeUrl(clientId));
    const body = `consent_id=${encodeURIComponent(consentIdFrom(page.text)!)}&decision=approve`;
    const cookie = cookieHeaderFrom(page);

    const crossOrigin = await postConsent(broker, body, { origin: 'https://evil.example', cookie });
    expect(crossOrigin.statusCode).toBe(403);
    const crossSite = await postConsent(broker, body, { 'sec-fetch-site': 'cross-site', cookie });
    expect(crossSite.statusCode).toBe(403);

    const nullCrossSite = await postConsent(broker, body, {
      origin: 'null',
      'sec-fetch-site': 'cross-site',
      cookie,
    });
    expect(nullCrossSite.statusCode).toBe(403);
    // A cross-origin form under the page's same-origin referrer policy sends Origin: null.
    const nullSameOrigin = await postConsent(broker, body, {
      origin: 'null',
      'sec-fetch-site': 'same-origin',
      cookie,
    });
    expect(nullSameOrigin.statusCode).toBe(403);

    const ok = await postConsent(broker, body, { 'sec-fetch-site': 'same-origin', cookie });
    expect(ok.statusCode).toBe(302);
  });

  it('serves the page so its own form POST carries the real Origin', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const page = await get(broker, authorizeUrl(clientId));
    expect(page.headers['Referrer-Policy']).toBe('same-origin');
    expect(page.text).toContain('<meta name="referrer" content="same-origin">');
    const body = `consent_id=${encodeURIComponent(consentIdFrom(page.text)!)}&decision=approve`;
    const approved = await postConsent(broker, body, {
      origin: TEST_ISSUER_ORIGIN,
      'sec-fetch-site': 'same-origin',
      cookie: cookieHeaderFrom(page),
    });
    expect(approved.statusCode).toBe(302);
    // The redirect to Lightdash must not leak the broker URL as a Referer.
    expect(approved.headers['Referrer-Policy']).toBe('no-referrer');
  });

  it('redirects a denial to the client with access_denied, state and iss', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const denied = await authorizeAndApprove(broker, authorizeUrl(clientId), { decision: 'deny' });
    expect(denied.res.statusCode).toBe(302);
    const target = location(denied.res);
    expect(target.origin + target.pathname).toBe(LOOPBACK);
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('state')).toBe('client-state');
    expect(target.searchParams.get('iss')).toBe(TEST_ISSUER_ORIGIN);
  });

  it('runs its own S256 PKCE on the Lightdash leg (RFC 9700 §2.1.1)', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const flow = await authorizeAndApprove(broker, authorizeUrl(clientId));
    const upstream = location(flow.res);
    const upstreamChallenge = upstream.searchParams.get('code_challenge');
    expect(upstream.searchParams.get('code_challenge_method')).toBe('S256');
    expect(upstreamChallenge).toMatch(/^[\w-]{43}$/);
    expect(upstreamChallenge).not.toBe(CHALLENGE);

    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        upstreamResponse({ access_token: 'ld-access', expires_in: 3600, token_type: 'Bearer' }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await completeCallback(broker, flow);
    const sent = new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    const verifier = sent.get('code_verifier');
    expect(verifier).toBeTruthy();
    expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(upstreamChallenge);
    vi.unstubAllGlobals();
  });

  it('binds the callback to the approving browser without burning the pending flow', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async () =>
          upstreamResponse({ access_token: 'ld-access', expires_in: 3600, token_type: 'Bearer' }),
        ),
    );
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const approved = await authorizeAndApprove(broker, authorizeUrl(clientId));

    const otherBrowser = await completeCallback(broker, { ...approved, authCookie: '' });
    expect(otherBrowser.statusCode).toBe(400);
    expect(otherBrowser.headers['Content-Type']).toBe('text/html; charset=utf-8');

    const done = await completeCallback(broker, approved);
    expect(done.statusCode).toBe(302);
    const target = location(done);
    expect(target.searchParams.get('code')).toBeTruthy();
    expect(target.searchParams.get('state')).toBe('client-state');
    expect(target.searchParams.get('iss')).toBe(TEST_ISSUER_ORIGIN);
    expect(setCookies(done).some((c) => /^__Host-ldmcp-auth-[0-9a-f]{16}=;/.test(c))).toBe(true);
  });

  it('maps upstream errors to fixed codes and drops the upstream description', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);

    const denied = await completeCallback(
      broker,
      await authorizeAndApprove(broker, authorizeUrl(clientId)),
      'error=access_denied&error_description=%3Cb%3Ephish%3C%2Fb%3E',
    );
    expect(location(denied).searchParams.get('error')).toBe('access_denied');
    expect(location(denied).searchParams.get('error_description')).toBeNull();

    const other = await completeCallback(
      broker,
      await authorizeAndApprove(broker, authorizeUrl(clientId)),
      'error=temporarily_unavailable&error_description=leak',
    );
    expect(location(other).searchParams.get('error')).toBe('server_error');
    expect(String(other.headers.Location)).not.toContain('leak');
  });

  it('requires an explicit code_challenge_method=S256 (RFC 7636 §4.3)', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const res = await get(
      broker,
      authorizeUrl(clientId).replace('&code_challenge_method=S256', ''),
    );
    expect(res.statusCode).toBe(302);
    expect(location(res).searchParams.get('error')).toBe('invalid_request');
    expect(location(res).searchParams.get('state')).toBe('client-state');
  });

  it('lets a dynamic client reuse its registration on a new loopback port (RFC 8252 §7.3)', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker, 'http://localhost:8787/callback');
    for (const uri of ['http://localhost:53111/callback', 'http://localhost/callback']) {
      const page = await get(broker, authorizeUrl(clientId, uri));
      expect(page.statusCode).toBe(200);
      expect(page.text).toContain(uri);
    }
    for (const uri of ['http://localhost:53111/other', 'http://127.0.0.1:8787/callback']) {
      const res = await get(broker, authorizeUrl(clientId, uri));
      expect(res.statusCode).toBe(400);
    }
  });

  it('rejects duplicated authorize parameters before showing a page', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const res = await get(broker, authorizeUrl(clientId, LOOPBACK, '&state=second'));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_request' });

    const twoResources = await get(
      broker,
      authorizeUrl(clientId, LOOPBACK, `&resource=${encodeURIComponent(RESOURCE)}`),
    );
    expect(twoResources.statusCode).toBe(400);
  });

  it('advertises RFC 9207 iss support and the registration endpoint', async () => {
    const broker = createOAuthBroker(config());
    const res = await get(broker, '/.well-known/oauth-authorization-server');
    expect(res.body).toMatchObject({
      authorization_response_iss_parameter_supported: true,
      registration_endpoint: `${TEST_ISSUER_ORIGIN}/oauth/register`,
    });
  });
});

describe('managed clients only (dynamic registration off)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still shows consent, naming the registration without claiming the app is verified', async () => {
    const broker = createOAuthBroker(config(MANAGED_ONLY));
    const page = await get(broker, authorizeUrl('claude-code'));
    expect(page.statusCode).toBe(200);
    expect(page.text).toContain('<strong>Claude Code</strong>');
    expect(page.text).toContain('administrator-registered client');
    expect(page.text).not.toContain('verified by');
    // Loopback redirect: any local process could claim it, so the page warns.
    expect(page.text).toContain('cannot verify which local application');
  });

  it('omits the local-application warning for an https redirect', async () => {
    const httpsRedirect = 'https://client.example/callback';
    const broker = createOAuthBroker(
      config({
        dynamicRegistration: false,
        managedClients: [
          { clientId: 'web-client', clientName: 'Web Client', redirectUris: [httpsRedirect] },
        ],
      }),
    );
    const page = await get(broker, authorizeUrl('web-client', httpsRedirect));
    expect(page.statusCode).toBe(200);
    expect(page.text).not.toContain('cannot verify which local application');
  });

  it('accepts loopback port variation but not a different path or host', async () => {
    const broker = createOAuthBroker(config(MANAGED_ONLY));
    const otherPort = await get(
      broker,
      authorizeUrl('claude-code', 'http://127.0.0.1:53111/callback'),
    );
    expect(otherPort.statusCode).toBe(200);

    for (const uri of ['http://127.0.0.1:8787/other', 'http://localhost:8787/callback']) {
      const res = await get(broker, authorizeUrl('claude-code', uri));
      expect(res.statusCode).toBe(400);
    }
  });

  it('turns off registration and unknown clients', async () => {
    const broker = createOAuthBroker(config(MANAGED_ONLY));
    const reg = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/register',
        JSON.stringify({ redirect_uris: [LOOPBACK] }),
        'application/json',
      ),
      reg,
      '/oauth/register',
    );
    expect(reg.statusCode).toBe(404);

    const unknown = await get(broker, authorizeUrl('someone-else'));
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toMatchObject({ error: 'invalid_client' });

    const metadata = await get(broker, '/.well-known/oauth-authorization-server');
    expect(metadata.body).not.toHaveProperty('registration_endpoint');
  });
});

describe('consent policy changes while the page is open', () => {
  it('does not redirect a denial to a client that is no longer allowed', async () => {
    const policy: OAuthClientPolicy = { ...MANAGED_ONLY };
    const broker = createOAuthBroker(config(policy));
    const page = await get(broker, authorizeUrl('claude-code'));
    policy.managedClients = [];
    const denied = await postConsent(
      broker,
      `consent_id=${encodeURIComponent(consentIdFrom(page.text)!)}&decision=deny`,
      { origin: TEST_ISSUER_ORIGIN, cookie: cookieHeaderFrom(page) },
    );
    expect(denied.statusCode).toBe(400);
    expect(denied.headers.Location).toBeUndefined();
  });
});

describe('protocol-native request bodies', () => {
  async function post(
    broker: OAuthBroker,
    path: string,
    body: string,
    contentType: string,
  ): Promise<MockResponse> {
    const res = mockRes();
    await broker.handle(mockReq('POST', path, body, contentType), res, path);
    return res;
  }

  it('accepts only form bodies at the token endpoint, with no-store', async () => {
    const broker = createOAuthBroker(config());
    const json = await post(
      broker,
      '/oauth/token',
      JSON.stringify({ grant_type: 'authorization_code', code: 'x' }),
      'application/json',
    );
    expect(json.statusCode).toBe(400);
    expect(json.body).toMatchObject({ error: 'invalid_request' });
    expect(json.headers['Cache-Control']).toBe('no-store');

    const duplicated = await post(
      broker,
      '/oauth/token',
      'grant_type=authorization_code&grant_type=refresh_token&code=x',
      'application/x-www-form-urlencoded; charset=utf-8',
    );
    expect(duplicated.statusCode).toBe(400);
    expect(duplicated.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Parameter grant_type is repeated or too long',
    });
  });

  it('accepts only form bodies on the consent POST', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const page = await get(broker, authorizeUrl(clientId));
    const consentId = consentIdFrom(page.text)!;
    const res = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        '/oauth/authorize',
        JSON.stringify({ consent_id: consentId, decision: 'approve' }),
        'application/json',
        { origin: TEST_ISSUER_ORIGIN, cookie: cookieHeaderFrom(page) },
      ),
      res,
      '/oauth/authorize',
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_request' });
    expect(res.headers.Location).toBeUndefined();
  });

  it('accepts only JSON at /oauth/register', async () => {
    const broker = createOAuthBroker(config());
    const form = await post(
      broker,
      '/oauth/register',
      `redirect_uris=${encodeURIComponent(LOOPBACK)}`,
      'application/x-www-form-urlencoded',
    );
    expect(form.statusCode).toBe(400);
    expect(form.body).toMatchObject({ error: 'invalid_request' });

    const notArray = await post(
      broker,
      '/oauth/register',
      JSON.stringify({ redirect_uris: LOOPBACK }),
      'application/json',
    );
    expect(notArray.statusCode).toBe(400);
    expect(notArray.body).toMatchObject({ error: 'invalid_client_metadata' });
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>x</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://evil.example/uuid',
    'http://evil.example/cb',
    'https://client.example/cb#frag',
    'mailto:attacker@example.com',
    'tel:+15551234567',
    'ftp://client.example/cb',
    'myapp://cb',
  ])('refuses to register the redirect URI %s (T09)', async (uri) => {
    const broker = createOAuthBroker(config());
    const res = await post(
      broker,
      '/oauth/register',
      JSON.stringify({ redirect_uris: [uri] }),
      'application/json',
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_redirect_uri' });
  });

  it('refuses a non-empty scope by redirecting invalid_scope with state and iss', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const res = await get(broker, authorizeUrl(clientId, LOOPBACK, '&scope=mcp%3Aread'));
    expect(res.statusCode).toBe(302);
    const target = location(res);
    expect(target.origin + target.pathname).toBe(LOOPBACK);
    expect(target.searchParams.get('error')).toBe('invalid_scope');
    expect(target.searchParams.get('state')).toBe('client-state');
    expect(target.searchParams.get('iss')).toBe(TEST_ISSUER_ORIGIN);
    expect(setCookies(res)).toEqual([]);

    // An empty scope is the same as none.
    const empty = await get(broker, authorizeUrl(clientId, LOOPBACK, '&scope='));
    expect(empty.statusCode).toBe(200);
  });

  it('redirects unsupported_response_type only after the redirect URI is proven', async () => {
    const broker = createOAuthBroker(config());
    const clientId = await register(broker);
    const token = await get(
      broker,
      authorizeUrl(clientId).replace('response_type=code', 'response_type=token'),
    );
    expect(token.statusCode).toBe(302);
    expect(location(token).searchParams.get('error')).toBe('unsupported_response_type');

    // Unregistered redirect: never redirect (open redirect), answer locally.
    const foreign = await get(
      broker,
      authorizeUrl(clientId, 'https://evil.example/cb').replace(
        'response_type=code',
        'response_type=token',
      ),
    );
    expect(foreign.statusCode).toBe(400);
    expect(foreign.headers.Location).toBeUndefined();
  });
});

describe('consent helpers', () => {
  it('escapes every untrusted value on the page', () => {
    const html = renderConsentPage(
      {
        consentId: '"><script>x</script>',
        formAction: 'https://mcp.example.com/oauth/authorize',
        client: { clientId: 'c', registeredName: '<img src=x onerror=alert(1)>' },
        redirectUri: 'myapp://cb?a=<b>&c="d"',
        lightdashUrl: 'https://app.lightdash.cloud',
        resource: RESOURCE,
      },
      'nonce',
    );
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;d&quot;');
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('accepts posts without Origin or Sec-Fetch-Site headers (non-browser or legacy agents)', () => {
    expect(isSameOriginPost(mockReq('POST', '/oauth/authorize'), TEST_ISSUER_ORIGIN)).toBe(true);
    expect(
      isSameOriginPost(
        mockReq('POST', '/oauth/authorize', undefined, undefined, { 'sec-fetch-site': 'none' }),
        TEST_ISSUER_ORIGIN,
      ),
    ).toBe(true);
  });
});
