import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { GrantTokenError, decodeGrantToken, encodeGrantToken, newGrantId } from './grant-token.js';

const NAMESPACE = 'https://mcp.example.com';
const STORE_KEY = Buffer.alloc(32, 7);

describe('grant token', () => {
  it('round-trips the grant id and generation', () => {
    const grantId = newGrantId();
    const token = encodeGrantToken(STORE_KEY, { grantId, generation: 42 }, NAMESPACE);
    expect(decodeGrantToken(STORE_KEY, token, NAMESPACE)).toEqual({ grantId, generation: 42 });
  });

  it('does not expose the grant id or generation in the clear', () => {
    const grantId = newGrantId();
    const token = encodeGrantToken(STORE_KEY, { grantId, generation: 7 }, NAMESPACE);
    expect(token.includes(grantId)).toBe(false);
    expect(Buffer.from(token.split('.')[2]!, 'base64url').toString('utf8')).not.toContain(grantId);
  });

  it('uses a fresh IV, so equal payloads mint different tokens', () => {
    const payload = { grantId: 'grant-x', generation: 1 };
    expect(encodeGrantToken(STORE_KEY, payload, NAMESPACE)).not.toBe(
      encodeGrantToken(STORE_KEY, payload, NAMESPACE),
    );
  });

  it('rejects a token with any byte of the ciphertext flipped', () => {
    const token = encodeGrantToken(STORE_KEY, { grantId: 'g', generation: 3 }, NAMESPACE);
    const [prefix, iv, ciphertext, tag] = token.split('.') as [string, string, string, string];
    const bytes = Buffer.from(ciphertext, 'base64url');
    bytes[0] = bytes[0]! ^ 0x01;
    const tampered = [prefix, iv, bytes.toString('base64url'), tag].join('.');
    expect(() => decodeGrantToken(STORE_KEY, tampered, NAMESPACE)).toThrow(GrantTokenError);
  });

  it('rejects a token minted for another deployment namespace', () => {
    const token = encodeGrantToken(STORE_KEY, { grantId: 'g', generation: 3 }, NAMESPACE);
    expect(() => decodeGrantToken(STORE_KEY, token, 'https://other.example.com')).toThrow(
      GrantTokenError,
    );
  });

  it('rejects a token under a different store key', () => {
    const token = encodeGrantToken(STORE_KEY, { grantId: 'g', generation: 3 }, NAMESPACE);
    expect(() => decodeGrantToken(randomBytes(32), token, NAMESPACE)).toThrow(GrantTokenError);
  });

  it('rejects a token with another prefix', () => {
    const token = encodeGrantToken(STORE_KEY, { grantId: 'g', generation: 3 }, NAMESPACE);
    const other = ['ldmcpr2', ...token.split('.').slice(1)].join('.');
    expect(() => decodeGrantToken(STORE_KEY, other, NAMESPACE)).toThrow(GrantTokenError);
  });

  it.each([
    ['empty', ''],
    ['two parts', 'a.b'],
    ['four parts', 'a.b.c.d'],
    ['short iv', 'AA.AA.AAAAAAAAAAAAAAAAAAAAAA'],
  ])('rejects a malformed token (%s)', (_label, token) => {
    expect(() => decodeGrantToken(STORE_KEY, token, NAMESPACE)).toThrow(GrantTokenError);
  });

  it('refuses to mint with an empty grant id or a bad generation', () => {
    expect(() => encodeGrantToken(STORE_KEY, { grantId: '', generation: 0 }, NAMESPACE)).toThrow(
      GrantTokenError,
    );
    expect(() => encodeGrantToken(STORE_KEY, { grantId: 'g', generation: -1 }, NAMESPACE)).toThrow(
      GrantTokenError,
    );
    expect(() => encodeGrantToken(STORE_KEY, { grantId: 'g', generation: 1.5 }, NAMESPACE)).toThrow(
      GrantTokenError,
    );
  });

  it('refuses a store key that is not 32 bytes', () => {
    expect(() =>
      encodeGrantToken(Buffer.alloc(16), { grantId: 'g', generation: 0 }, NAMESPACE),
    ).toThrow('32 bytes');
  });

  it('mints high-entropy grant ids', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newGrantId()));
    expect(ids.size).toBe(200);
    expect(newGrantId().length).toBe(43);
  });
});
