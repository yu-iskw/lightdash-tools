import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

/** Distinct from the refresh-token AAD. Binds client id and the redirect set. */
const AAD_PREFIX = 'lightdash-tools:oauth-client:v1';
const MALFORMED_RECORD = 'Malformed client record';

export class ClientCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientCryptoError';
  }
}

export interface ClientRecordContext {
  clientId: string;
  redirectUris: readonly string[];
  createdAt: number;
}

/** Stable order so the tag does not depend on registration order. */
function canonicalRedirectUris(redirectUris: readonly string[]): string[] {
  return [...redirectUris].sort();
}

function lengthPrefixed(value: string): string {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

function additionalData(context: ClientRecordContext): Buffer {
  const fields = [
    AAD_PREFIX,
    context.clientId,
    String(context.createdAt),
    ...canonicalRedirectUris(context.redirectUris),
  ];
  return Buffer.from(fields.map((field) => lengthPrefixed(field)).join('\0'), 'utf8');
}

const SEALED_BODY = Buffer.from('ok');

/** The tag fails if client id, redirects, or createdAt change. The body is not a second copy of them. */
export function encryptClientRecord(key: Buffer, context: ClientRecordContext): string {
  assertKey(key);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(additionalData(context));
  const ciphertext = Buffer.concat([cipher.update(SEALED_BODY), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, ciphertext, tag].map((part) => part.toString('base64url')).join('.');
}

/** Throws when the tag does not match the stored client id and redirect set. */
export function decryptClientRecord(
  key: Buffer,
  payload: string,
  context: ClientRecordContext,
): void {
  assertKey(key);
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new ClientCryptoError(MALFORMED_RECORD);
  }
  const [ivPart, cipherPart, tagPart] = parts;
  if (!ivPart || !cipherPart || !tagPart) {
    throw new ClientCryptoError(MALFORMED_RECORD);
  }
  const iv = Buffer.from(ivPart, 'base64url');
  const ciphertext = Buffer.from(cipherPart, 'base64url');
  const tag = Buffer.from(tagPart, 'base64url');
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new ClientCryptoError(MALFORMED_RECORD);
  }
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(additionalData(context));
  decipher.setAuthTag(tag);
  try {
    decipher.update(ciphertext);
    decipher.final();
  } catch {
    throw new ClientCryptoError('Client record authentication failed');
  }
}

function assertKey(key: Buffer): void {
  if (key.length !== KEY_LENGTH) {
    throw new ClientCryptoError('Store key must be 32 bytes');
  }
}
