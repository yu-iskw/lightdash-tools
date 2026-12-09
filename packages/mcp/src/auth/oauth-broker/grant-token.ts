/**
 * Refresh token given to clients: an opaque, integrity-protected reference to a
 * grant id and generation.
 *
 * AES-256-GCM over `{ grantId, generation }` under a key derived from the store
 * key with HKDF, so it does not reuse the upstream-credential encryption key.
 * The deployment namespace is bound as additional data, so a token minted for
 * one deployment is rejected by another. Clients cannot read or forge it.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export class GrantTokenError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'GrantTokenError';
    this.cause = options?.cause;
  }
}

export interface GrantTokenPayload {
  grantId: string;
  generation: number;
}

const INVALID_TOKEN = 'Invalid refresh token';
/** Same prefix as the refresh tokens of the previous design, so clients see one format. */
const TOKEN_PREFIX = 'ldmcpr1';
const HKDF_INFO = 'lightdash-tools:oauth-grant-token:v1';
const AAD_PREFIX = 'lightdash-tools:oauth-grant-token:v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const GRANT_ID_BYTES = 32;

/** Random grant id, base64url, 256 bits. */
export function newGrantId(): string {
  return randomBytes(GRANT_ID_BYTES).toString('base64url');
}

/** Encrypts and authenticates a grant reference. Output is `ldmcpr1.iv.ciphertext.tag`, base64url. */
export function encodeGrantToken(
  storeKey: Buffer,
  payload: GrantTokenPayload,
  namespace: string,
): string {
  assertPayload(payload);
  const key = deriveTokenKey(storeKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(additionalData(namespace));
  const plaintext = Buffer.from(JSON.stringify([payload.grantId, payload.generation]), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encoded = [iv, ciphertext, tag].map((part) => part.toString('base64url'));
  return [TOKEN_PREFIX, ...encoded].join('.');
}

/** Verifies and decodes a token minted by `encodeGrantToken`. Throws on any failure. */
export function decodeGrantToken(
  storeKey: Buffer,
  token: string,
  namespace: string,
): GrantTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) throw new GrantTokenError(INVALID_TOKEN);
  const iv = Buffer.from(parts[1]!, 'base64url');
  const ciphertext = Buffer.from(parts[2]!, 'base64url');
  const tag = Buffer.from(parts[3]!, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES || ciphertext.length === 0) {
    throw new GrantTokenError(INVALID_TOKEN);
  }

  const decipher = createDecipheriv('aes-256-gcm', deriveTokenKey(storeKey), iv);
  decipher.setAAD(additionalData(namespace));
  decipher.setAuthTag(tag);
  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (error) {
    throw new GrantTokenError(INVALID_TOKEN, { cause: error });
  }

  return parsePayload(plaintext);
}

function parsePayload(plaintext: string): GrantTokenPayload {
  const decoded: unknown = JSON.parse(plaintext);
  if (!Array.isArray(decoded) || decoded.length !== 2) throw new GrantTokenError(INVALID_TOKEN);
  const [grantId, generation] = decoded as [unknown, unknown];
  if (typeof grantId !== 'string' || grantId.length === 0) {
    throw new GrantTokenError(INVALID_TOKEN);
  }
  if (!isGeneration(generation)) throw new GrantTokenError(INVALID_TOKEN);
  return { grantId, generation };
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function deriveTokenKey(storeKey: Buffer): Buffer {
  if (storeKey.length !== KEY_BYTES) {
    throw new GrantTokenError('OAuth store key must be 32 bytes');
  }
  return Buffer.from(hkdfSync('sha256', storeKey, Buffer.alloc(0), HKDF_INFO, KEY_BYTES));
}

function additionalData(namespace: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}\0${namespace}`, 'utf8');
}

function assertPayload(payload: GrantTokenPayload): void {
  if (payload.grantId.length === 0) throw new GrantTokenError('grantId must be non-empty');
  if (!Number.isSafeInteger(payload.generation) || payload.generation < 0) {
    throw new GrantTokenError('generation must be a non-negative safe integer');
  }
}
