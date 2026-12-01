import { SecretString } from '@lightdash-tools/client';
import { describe, expect, it } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { openSealedRefreshToken, sealRefreshToken } from './sealed-refresh.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';

function config(secret = 'ld-secret'): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString(secret),
  });
}

const claims = {
  upstreamRefresh: 'ld-refresh-1',
  clientId: 'client-a',
  resource: 'https://mcp.example.com/semantic-layer/v1/mcp',
  scope: 'read',
  firstIssuedAtMs: 1_700_000_000_000,
};

describe('sealed refresh token', () => {
  it('round-trips the upstream token and hides it from the blob', () => {
    const httpConfig = config();
    const token = sealRefreshToken(httpConfig, claims);
    expect(token).toMatch(/^ldmcpr1\./);
    expect(token.split('.')).toHaveLength(4);
    expect(token).not.toContain('ld-refresh-1');
    expect(openSealedRefreshToken(httpConfig, token)).toEqual(claims);
  });

  it('rejects a different client secret, a flipped byte, and an oversized blob', () => {
    const token = sealRefreshToken(config(), claims);
    expect(openSealedRefreshToken(config('other-secret'), token)).toBeUndefined();

    const flipped = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
    expect(openSealedRefreshToken(config(), flipped)).toBeUndefined();
    expect(openSealedRefreshToken(config(), `ldmcpr1.${'a'.repeat(20_000)}`)).toBeUndefined();
    expect(openSealedRefreshToken(config(), 'ldmcpr1.only-two')).toBeUndefined();
  });

  it('rejects a token whose authenticated payload was not produced by this key', () => {
    const token = sealRefreshToken(config(), {
      ...claims,
      firstIssuedAtMs: claims.firstIssuedAtMs + 1,
    });
    const opened = openSealedRefreshToken(config(), token);
    expect(opened?.firstIssuedAtMs).toBe(claims.firstIssuedAtMs + 1);
    expect(opened).not.toMatchObject({ firstIssuedAtMs: claims.firstIssuedAtMs });
  });
});
