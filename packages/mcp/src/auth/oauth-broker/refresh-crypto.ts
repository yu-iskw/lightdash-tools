import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { OAuthClientKind } from './refresh-grant-state.js';

export class RefreshCryptoError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'RefreshCryptoError';
    this.cause = options?.cause;
  }
}

const INVALID_PAYLOAD = 'Invalid encrypted refresh token';
const AAD_PREFIX = 'lightdash-tools:oauth-refresh-token:v2';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Grant fields bound into the AES-GCM tag. A ciphertext cannot be moved to another
 * grant, replayed at another generation, or reused after the session end is changed.
 */
export interface RefreshCipherContext {
  grantId: string;
  generation: number;
  clientId: string;
  clientKind: OAuthClientKind;
  resource: string;
  expiresAtMs: number;
}

/** Encrypts one upstream refresh token. Output is `iv.ciphertext.tag`, base64url. */
export function encryptRefreshToken(
  key: Buffer,
  refreshToken: string,
  context: RefreshCipherContext,
): string {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(additionalData(context));
  const ciphertext = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, ciphertext, tag].map((part) => part.toString('base64url')).join('.');
}

/** Decrypts a value produced by `encryptRefreshToken`. Throws on tampering or a wrong key. */
export function decryptRefreshToken(
  key: Buffer,
  payload: string,
  context: RefreshCipherContext,
): string {
  assertKey(key);
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new RefreshCryptoError(INVALID_PAYLOAD);
  }
  const iv = Buffer.from(parts[0]!, 'base64url');
  const ciphertext = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES || ciphertext.length === 0) {
    throw new RefreshCryptoError(INVALID_PAYLOAD);
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(additionalData(context));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (error) {
    throw new RefreshCryptoError(INVALID_PAYLOAD, { cause: error });
  }
}

function additionalData(context: RefreshCipherContext): Buffer {
  const fields = [
    AAD_PREFIX,
    context.grantId,
    String(context.generation),
    context.clientId,
    context.clientKind,
    context.resource,
    String(context.expiresAtMs),
  ];
  return Buffer.from(
    fields.map((field) => `${Buffer.byteLength(field, 'utf8')}:${field}`).join('\0'),
    'utf8',
  );
}

function assertKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new RefreshCryptoError('OAuth store key must be 32 bytes');
  }
}
