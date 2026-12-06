import { SecretString } from '@lightdash-tools/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import {
  LIGHTDASH_TOKEN_MAX_RESPONSE_BYTES,
  LightdashTokenRequestError,
  lightdashTokenOutcome,
  parseLightdashTokenResponse,
  refreshLightdashAccessToken,
} from './lightdash-token.js';
import { upstreamResponse } from './test-broker-flow.js';

const config = makeTestMcpHttpConfig({
  oauthClientId: 'ld-client',
  oauthClientSecret: new SecretString('ld-secret'),
});

function networkError(code: string): TypeError {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(code), { code }),
  });
}

async function outcomeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LightdashTokenRequestError);
    return lightdashTokenOutcome(error);
  }
  throw new Error('expected the request to fail');
}

describe('Lightdash token client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([1, 366 * 86_400])('accepts an integer expires_in of %i seconds', (expiresIn) => {
    expect(parseLightdashTokenResponse({ access_token: 'a', expires_in: expiresIn })).toMatchObject(
      {
        expires_in: expiresIn,
      },
    );
  });

  it('refuses redirects and posts the confidential client', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      upstreamResponse({
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 60,
        token_type: 'bearer',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(refreshLightdashAccessToken(config, 'old')).resolves.toMatchObject({
      access_token: 'a',
      refresh_token: 'r',
      expires_in: 60,
    });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe('error');
    expect(String(init.body)).toContain('client_secret=ld-secret');
  });

  it.each([
    ['ECONNREFUSED', 'not_dispatched'],
    ['ENOTFOUND', 'not_dispatched'],
    ['UND_ERR_CONNECT_TIMEOUT', 'not_dispatched'],
    ['ECONNRESET', 'unknown'],
    ['UND_ERR_HEADERS_TIMEOUT', 'unknown'],
  ])('classifies a %s fetch failure as %s', async (code, outcome) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(networkError(code)));
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe(outcome);
  });

  it('classifies a cyclic cause chain without a code as unknown instead of overflowing', async () => {
    const a = new TypeError('fetch failed') as TypeError & { cause?: unknown };
    const b = new Error('inner') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(a));
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe('unknown');
  });

  it('treats an abort/timeout without a code as unknown', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError')),
    );
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe('unknown');
  });

  it.each([
    [400, 'rejected'],
    [401, 'rejected'],
    [408, 'unknown'],
    [429, 'unknown'],
    [500, 'unknown'],
    [503, 'unknown'],
  ])('classifies HTTP %i as %s', async (status, outcome) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => upstreamResponse({ error: 'invalid_grant' }, status)),
    );
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe(outcome);
  });

  it('does not put raw upstream error text in the error message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => upstreamResponse('secret-ish <html>', 400)),
    );
    await expect(refreshLightdashAccessToken(config, 'old')).rejects.toThrow(
      'Lightdash token exchange failed (400)',
    );
  });

  it('treats an oversized or non-JSON success body as unknown', async () => {
    const big = 'x'.repeat(LIGHTDASH_TOKEN_MAX_RESPONSE_BYTES + 1);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response(big, { status: 200 })),
    );
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe('unknown');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response('not json', { status: 200 })),
    );
    expect(await outcomeOf(refreshLightdashAccessToken(config, 'old'))).toBe('unknown');
  });

  it.each([
    ['missing access_token', { token_type: 'bearer' }],
    ['non-bearer token_type', { access_token: 'a', token_type: 'mac' }],
    ['zero expires_in', { access_token: 'a', expires_in: 0 }],
    ['negative expires_in', { access_token: 'a', expires_in: -5 }],
    ['huge expires_in', { access_token: 'a', expires_in: 400 * 86_400 }],
    ['string expires_in', { access_token: 'a', expires_in: '60' }],
    ['fractional expires_in', { access_token: 'a', expires_in: 0.5 }],
    ['non-integer expires_in', { access_token: 'a', expires_in: 59.9 }],
    ['NaN expires_in', { access_token: 'a', expires_in: Number.NaN }],
    ['infinite expires_in', { access_token: 'a', expires_in: Number.POSITIVE_INFINITY }],
    ['just over 366 days', { access_token: 'a', expires_in: 366 * 86_400 + 1 }],
    ['oversized token', { access_token: 'a'.repeat(9000) }],
    ['array body', []],
  ])('rejects a malformed success body (%s) as unknown', (_label, body) => {
    try {
      parseLightdashTokenResponse(body);
      throw new Error('expected a throw');
    } catch (error) {
      expect(lightdashTokenOutcome(error)).toBe('unknown');
    }
  });
});
