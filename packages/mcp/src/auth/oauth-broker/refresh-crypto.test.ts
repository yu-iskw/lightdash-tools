import { describe, expect, it } from 'vitest';

import { decodeStoreKey } from '../../config/oauth-store-key.js';

import { decryptRefreshToken, encryptRefreshToken } from './refresh-crypto.js';

const key = Buffer.alloc(32, 7);
const context = {
  grantId: 'grant-a',
  generation: 0,
  clientId: 'client-a',
  clientKind: 'dynamic' as const,
  resource: 'https://mcp.example.com/semantic-layer/v1/mcp',
  expiresAtMs: 1_700_000_000_000,
};

describe('refresh token encryption', () => {
  it('round-trips a refresh token', () => {
    const encrypted = encryptRefreshToken(key, 'ld-refresh', context);
    expect(encrypted).not.toContain('ld-refresh');
    expect(decryptRefreshToken(key, encrypted, context)).toBe('ld-refresh');
  });

  it('rejects a ciphertext whose session end was changed', () => {
    const encrypted = encryptRefreshToken(key, 'ld-refresh', context);
    expect(() =>
      decryptRefreshToken(key, encrypted, {
        ...context,
        expiresAtMs: context.expiresAtMs + 60_000,
      }),
    ).toThrow();
  });

  it('rejects a ciphertext moved to another grant', () => {
    const encrypted = encryptRefreshToken(key, 'ld-refresh', context);
    expect(() => decryptRefreshToken(key, encrypted, { ...context, grantId: 'grant-b' })).toThrow();
  });

  it('rejects a ciphertext replayed at another generation', () => {
    const encrypted = encryptRefreshToken(key, 'ld-refresh', context);
    expect(() => decryptRefreshToken(key, encrypted, { ...context, generation: 1 })).toThrow();
  });

  it('rejects a ciphertext encrypted with a different key', () => {
    const encrypted = encryptRefreshToken(key, 'ld-refresh', context);
    expect(() => decryptRefreshToken(Buffer.alloc(32, 8), encrypted, context)).toThrow();
  });

  it('accepts standard and url-safe base64 keys of 32 bytes', () => {
    expect(decodeStoreKey(key.toString('base64')).equals(key)).toBe(true);
    expect(decodeStoreKey(key.toString('base64url')).equals(key)).toBe(true);
  });

  it('rejects a key that is not 32 bytes', () => {
    expect(() => decodeStoreKey(Buffer.alloc(16, 1).toString('base64'))).toThrow(/32 bytes/);
  });
});
