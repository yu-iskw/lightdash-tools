/**
 * Self-contained dynamic client id (ADR-0038).
 *
 * `client_id` is `ldmcpc1.<iv>.<ciphertext>.<tag>`. Any replica that shares
 * the OAuth client secret can read the redirect set. There is no TTL: the id
 * is not a credential, and PKCE plus the exact redirect URI still gate the code.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';

const CLIENT_PREFIX = 'ldmcpc1';
const KEY_CONTEXT = 'lightdash-tools:oauth-client-sealed:v1';
const AAD = Buffer.from(KEY_CONTEXT, 'utf8');
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_CLIENT_ID_LENGTH = 8 * 1024;

export interface SealedClientClaims {
  redirectUris: readonly string[];
  createdAt: number;
}

interface SealedClientPayload {
  v: 1;
  redirectUris: string[];
  createdAt: number;
}

export interface SealedClientCodec {
  seal(claims: SealedClientClaims): string;
  /** Undefined when the id is missing, tampered, or not a sealed client id. */
  open(clientId: string): SealedClientClaims | undefined;
}

function deriveKey(config: McpHttpConfig): Buffer {
  if (!config.oauthClientSecret) {
    throw new Error('OAuth client secret is required to seal client ids');
  }
  return createHmac('sha256', config.oauthClientSecret.expose()).update(KEY_CONTEXT).digest();
}

function isPayload(value: unknown): value is SealedClientPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    Array.isArray(record.redirectUris) &&
    record.redirectUris.length > 0 &&
    record.redirectUris.every((uri) => typeof uri === 'string' && uri.length > 0) &&
    typeof record.createdAt === 'number' &&
    Number.isSafeInteger(record.createdAt)
  );
}

/** Canonical redirect list so registration order does not change the id contents. */
function canonicalRedirectUris(redirectUris: readonly string[]): string[] {
  return [...new Set(redirectUris)].sort();
}

export function createSealedClientCodec(config: McpHttpConfig): SealedClientCodec {
  return {
    seal(claims: SealedClientClaims): string {
      const redirectUris = canonicalRedirectUris(claims.redirectUris);
      if (redirectUris.length === 0) {
        throw new Error('At least one redirect URI is required');
      }
      const payload: SealedClientPayload = {
        v: 1,
        redirectUris,
        createdAt: claims.createdAt,
      };
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', deriveKey(config), iv);
      cipher.setAAD(AAD);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(payload), 'utf8'),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return [
        CLIENT_PREFIX,
        iv.toString('base64url'),
        ciphertext.toString('base64url'),
        tag.toString('base64url'),
      ].join('.');
    },

    open(clientId: string): SealedClientClaims | undefined {
      if (clientId.length === 0 || clientId.length > MAX_CLIENT_ID_LENGTH) return undefined;
      if (!config.oauthClientSecret) return undefined;
      const parts = clientId.split('.');
      if (parts.length !== 4 || parts[0] !== CLIENT_PREFIX) return undefined;

      try {
        const iv = Buffer.from(parts[1]!, 'base64url');
        const ciphertext = Buffer.from(parts[2]!, 'base64url');
        const tag = Buffer.from(parts[3]!, 'base64url');
        if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES || ciphertext.length === 0) {
          return undefined;
        }
        const decipher = createDecipheriv('aes-256-gcm', deriveKey(config), iv);
        decipher.setAAD(AAD);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
          'utf8',
        );
        const parsed = JSON.parse(plaintext) as unknown;
        if (!isPayload(parsed)) return undefined;
        return { redirectUris: parsed.redirectUris, createdAt: parsed.createdAt };
      } catch {
        return undefined;
      }
    },
  };
}
