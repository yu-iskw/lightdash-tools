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

    // Flip a ciphertext character. The tag's final character can be unused padding
    // bits and still decode to the same bytes (see mcp-access-token.test.ts).
    const parts = token.split('.');
    const ciphertext = parts[2] ?? '';
    parts[2] = `${ciphertext.slice(0, 4)}${ciphertext[4] === 'A' ? 'B' : 'A'}${ciphertext.slice(5)}`;
    expect(openSealedRefreshToken(config(), parts.join('.'))).toBeUndefined();
    expect(openSealedRefreshToken(config(), `ldmcpr1.${'a'.repeat(20_000)}`)).toBeUndefined();
    expect(openSealedRefreshToken(config(), 'ldmcpr1.only-two')).toBeUndefined();
  });
});
