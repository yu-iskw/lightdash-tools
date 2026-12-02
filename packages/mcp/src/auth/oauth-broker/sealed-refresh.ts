/**
 * Stateless MCP refresh token (ADR-0038).
 *
 * The Lightdash refresh token sits inside AES-256-GCM ciphertext. The key is
 * derived from the OAuth client secret, same distribution as `ldmcp1.*`.
 * There is no store row to move the ciphertext onto, so the authenticated
 * payload binds client, resource, scope, and the absolute session start.
 * The purpose-string AAD keeps this blob distinct from access tokens and client ids.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';

const TOKEN_PREFIX = 'ldmcpr1';
const KEY_CONTEXT = 'lightdash-tools:oauth-refresh-sealed:v1';
const AAD = Buffer.from(KEY_CONTEXT, 'utf8');
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_TOKEN_LENGTH = 16 * 1024;

export interface SealedRefreshClaims {
  upstreamRefresh: string;
  clientId: string;
  resource: string;
  scope?: string;
  firstIssuedAtMs: number;
}

interface SealedRefreshPayload {
  v: 1;
  u: string;
  c: string;
  r: string;
  s?: string;
  t: number;
}

function deriveKey(config: McpHttpConfig): Buffer {
  if (!config.oauthClientSecret) {
    throw new Error('OAuth client secret is required to seal refresh tokens');
  }
  return createHmac('sha256', config.oauthClientSecret.expose()).update(KEY_CONTEXT).digest();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPayload(value: unknown): value is SealedRefreshPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    isNonEmptyString(record.u) &&
    isNonEmptyString(record.c) &&
    isNonEmptyString(record.r) &&
    (record.s === undefined || typeof record.s === 'string') &&
    typeof record.t === 'number' &&
    Number.isSafeInteger(record.t)
  );
}

/** Seals one upstream refresh token. Output is `ldmcpr1.<iv>.<ciphertext>.<tag>`. */
export function sealRefreshToken(config: McpHttpConfig, claims: SealedRefreshClaims): string {
  if (claims.upstreamRefresh.length === 0) {
    throw new Error('Upstream refresh token is required');
  }
  const payload: SealedRefreshPayload = {
    v: 1,
    u: claims.upstreamRefresh,
    c: claims.clientId,
    r: claims.resource,
    t: claims.firstIssuedAtMs,
    ...(claims.scope !== undefined ? { s: claims.scope } : {}),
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
    TOKEN_PREFIX,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join('.');
}

/** Returns undefined for a malformed, tampered, expired-key, or oversized token. */
export function openSealedRefreshToken(
  config: McpHttpConfig,
  token: string,
): SealedRefreshClaims | undefined {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return undefined;
  if (!config.oauthClientSecret) return undefined;

  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return undefined;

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
    return {
      upstreamRefresh: parsed.u,
      clientId: parsed.c,
      resource: parsed.r,
      scope: parsed.s,
      firstIssuedAtMs: parsed.t,
    };
  } catch {
    return undefined;
  }
}
