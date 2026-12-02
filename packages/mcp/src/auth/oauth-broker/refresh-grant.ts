import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { decodeStoreKey } from '../../config/oauth-store-key.js';

import {
  isRetryableLightdashTokenError,
  LightdashTokenRequestError,
  refreshLightdashAccessToken,
} from './lightdash-token.js';
import { McpAccessTokenExpiredError, mintMcpAccessToken } from './mcp-access-token.js';
import { decryptRefreshToken, encryptRefreshToken, RefreshCryptoError } from './refresh-crypto.js';
import { ignoreRefreshStoreError, RefreshStoreError, sessionEndMs } from './refresh-store.js';
import { openSealedRefreshToken, sealRefreshToken } from './sealed-refresh.js';

import type { McpHttpConfig, OAuthRefreshPolicy } from '../../config/load-mcp-config.js';
import type { IssuedAuthorizationCode } from './pending-store.js';
import type { RefreshCipherContext } from './refresh-crypto.js';
import type { ConsumeResult, RefreshStore, RefreshStoreRecord } from './refresh-store.js';
import type { SealedRefreshClaims } from './sealed-refresh.js';

const REFRESH_PREFIX = 'ldmcpr1';
const INVALID_REFRESH_TOKEN = 'Invalid refresh token';
const REFRESH_STORE_UNAVAILABLE = 'Refresh store is unavailable';

export interface TokenErrorResult {
  status: number;
  body: { error: string; error_description: string };
}

interface TokenEndpointResult {
  status: number;
  body: Record<string, number | string | undefined>;
}

type AttachRefreshResult = { ok: false } | { ok: true; refreshToken?: string };

type Step<T> = { ok: false; error: TokenErrorResult } | { ok: true; value: T };

interface RotatedUpstream {
  refresh_token?: string;
  access_token: string;
  expires_in?: number;
}

function stop<T>(error: TokenErrorResult): Step<T> {
  return { ok: false, error };
}

function mintRefreshHandle(): { token: string; digest: string } {
  const handle = randomBytes(32).toString('base64url');
  return { token: `${REFRESH_PREFIX}.${handle}`, digest: digestHandle(handle) };
}

/** Returns the store key for an `ldmcpr1` token, or undefined when the token is malformed. */
export function digestOfRefreshToken(token: string): string | undefined {
  const dot = token.indexOf('.');
  if (dot <= 0) return undefined;
  const prefix = token.slice(0, dot);
  const handle = token.slice(dot + 1);
  if (prefix !== REFRESH_PREFIX || handle.length === 0 || handle.includes('.')) return undefined;
  return digestHandle(handle);
}

/**
 * Stores the upstream refresh token from a code exchange and returns the MCP handle.
 * `ok: false` means the store was unavailable and the authorization code should be restored.
 */
export async function attachRefreshToken(input: {
  config: McpHttpConfig;
  refreshStore: RefreshStore;
  issued: IssuedAuthorizationCode;
  nowMs: number;
}): Promise<AttachRefreshResult> {
  const refresh = input.config.oauthRefresh;
  const upstream = input.issued.lightdashRefreshToken;
  if (!refresh || refresh.kind === 'sealed' || !upstream) {
    if (refresh && refresh.kind !== 'sealed' && !upstream) {
      console.warn(
        'Lightdash token response did not include a refresh_token; MCP refresh was not issued',
      );
    }
    return { ok: true };
  }

  const minted = mintRefreshHandle();
  try {
    const familyId = randomUUID();
    await input.refreshStore.put(
      minted.digest,
      newRecord(input.issued, refresh, upstream, {
        handleDigest: minted.digest,
        familyId,
        firstIssuedAtMs: input.nowMs,
      }),
    );
  } catch (error) {
    if (error instanceof RefreshStoreError) return { ok: false };
    throw error;
  }
  return { ok: true, refreshToken: minted.token };
}

/** Seals the upstream refresh token into the MCP refresh token. No store write. */
export function attachSealedRefreshToken(input: {
  config: McpHttpConfig;
  issued: IssuedAuthorizationCode;
  nowMs: number;
}): AttachRefreshResult {
  const refresh = input.config.oauthRefresh;
  if (!refresh || refresh.kind !== 'sealed') return { ok: true };
  const upstream = input.issued.lightdashRefreshToken;
  if (!upstream) {
    console.warn(
      'Lightdash token response did not include a refresh_token; MCP refresh was not issued',
    );
    return { ok: true };
  }
  return {
    ok: true,
    refreshToken: sealRefreshToken(input.config, {
      upstreamRefresh: upstream,
      clientId: input.issued.clientId,
      resource: input.issued.resource,
      scope: input.issued.scope,
      firstIssuedAtMs: input.nowMs,
    }),
  };
}

async function handleSealedRefreshTokenGrant(input: {
  config: McpHttpConfig;
  refresh: { maxSessionSeconds: number };
  refreshToken: string;
  resource?: string;
  clientId?: string;
  isResourceAllowed?: (resource: string) => boolean;
  nowMs: number;
}): Promise<TokenEndpointResult> {
  const opened = openSealedRefreshToken(input.config, input.refreshToken);
  if (!opened) return invalidGrant(INVALID_REFRESH_TOKEN);

  const mismatch = mismatchReason(opened, {
    resource: input.resource,
    clientId: input.clientId,
    isResourceAllowed: input.isResourceAllowed,
  });
  if (mismatch !== undefined) return invalidGrant(mismatch);
  if (input.nowMs > sessionEndMs(opened.firstIssuedAtMs, input.refresh.maxSessionSeconds)) {
    return invalidGrant('Session expired. Log in again.');
  }

  let rotated: RotatedUpstream;
  try {
    rotated = await refreshLightdashAccessToken(input.config, opened.upstreamRefresh);
  } catch (error) {
    if (isRetryableLightdashTokenError(error)) {
      return unavailable('Upstream token refresh is unavailable');
    }
    if (error instanceof LightdashTokenRequestError) {
      return invalidGrant('Upstream refresh was rejected');
    }
    throw error;
  }
  if (!rotated.refresh_token) {
    return invalidGrant('Upstream refresh did not rotate the refresh token');
  }

  const minted = mintRotatedAccessToken(
    { config: input.config, record: opened, refresh: input.refresh, nowMs: input.nowMs },
    rotated,
  );
  if (!minted) {
    return invalidGrant('Upstream Lightdash credential expired before broker token issuance');
  }

  return {
    status: 200,
    body: {
      access_token: minted.accessToken,
      token_type: 'Bearer',
      expires_in: minted.expiresIn,
      refresh_token: sealRefreshToken(input.config, resealedClaims(opened, rotated.refresh_token)),
      scope: opened.scope,
    },
  };
}

function resealedClaims(opened: SealedRefreshClaims, upstreamRefresh: string): SealedRefreshClaims {
  return {
    upstreamRefresh,
    clientId: opened.clientId,
    resource: opened.resource,
    scope: opened.scope,
    firstIssuedAtMs: opened.firstIssuedAtMs,
  };
}

/** Refresh-grant handler. `resource` is already canonical and allowed. */
interface RefreshGrantMatcher {
  resource?: string;
  clientId?: string;
  isResourceAllowed?: (resource: string) => boolean;
}

export async function handleRefreshTokenGrant(input: {
  config: McpHttpConfig;
  refreshStore?: RefreshStore;
  refreshToken: string;
  resource?: string;
  clientId?: string;
  isResourceAllowed?: (resource: string) => boolean;
  nowMs?: number;
}): Promise<TokenEndpointResult> {
  const refresh = input.config.oauthRefresh;
  if (!refresh) return unsupportedGrantType();

  const nowMs = input.nowMs ?? Date.now();
  if (refresh.kind === 'sealed') {
    return handleSealedRefreshTokenGrant({
      config: input.config,
      refresh,
      refreshToken: input.refreshToken,
      resource: input.resource,
      clientId: input.clientId,
      isResourceAllowed: input.isResourceAllowed,
      nowMs,
    });
  }
  if (!input.refreshStore) return unavailable(REFRESH_STORE_UNAVAILABLE);

  const digest = digestOfRefreshToken(input.refreshToken);
  if (!digest) return invalidGrant(INVALID_REFRESH_TOKEN);

  const taken = await takeUsableRecord(
    input.refreshStore,
    digest,
    refresh,
    {
      resource: input.resource,
      clientId: input.clientId,
      isResourceAllowed: input.isResourceAllowed,
    },
    nowMs,
  );
  if (!taken.ok) return taken.error;
  return rotateRefreshGrant({
    config: input.config,
    store: input.refreshStore,
    digest,
    record: taken.value.record,
    upstreamRefresh: taken.value.upstreamRefresh,
    refresh,
    nowMs,
  });
}

function mismatchReason(
  record: { clientId: string; resource: string },
  match: RefreshGrantMatcher,
): string | undefined {
  if (match.clientId !== undefined && record.clientId !== match.clientId) {
    return 'client_id mismatch';
  }
  if (match.resource !== undefined && record.resource !== match.resource) {
    return 'resource mismatch';
  }
  if (
    match.resource === undefined &&
    match.isResourceAllowed !== undefined &&
    !match.isResourceAllowed(record.resource)
  ) {
    return 'resource mismatch';
  }
  return undefined;
}

async function takeUsableRecord(
  store: RefreshStore,
  digest: string,
  refresh: OAuthRefreshPolicy,
  match: RefreshGrantMatcher,
  nowMs: number,
): Promise<Step<{ record: RefreshStoreRecord; upstreamRefresh: string }>> {
  const consumed = await consumeOrUnavailable(store, digest);
  if (!consumed) return stop(unavailable(REFRESH_STORE_UNAVAILABLE));
  if (consumed.status === 'missing') return stop(invalidGrant('Invalid or expired refresh token'));

  const record = consumed.record;
  const upstreamRefresh = decryptStoredRefresh(refresh, digest, record);
  if (upstreamRefresh === undefined) {
    console.warn('OAuth refresh token could not be decrypted');
    await ignoreRefreshStoreError(store.delete(digest));
    return stop(invalidGrant(INVALID_REFRESH_TOKEN));
  }
  if (consumed.status === 'reused') {
    return revokeAndReject(
      store,
      record.familyId,
      `OAuth refresh token reuse; revoking family ${record.familyId}`,
      'Refresh token has already been used',
    );
  }
  if (nowMs > sessionEndMs(record.firstIssuedAtMs, refresh.maxSessionSeconds)) {
    return revokeAndReject(
      store,
      record.familyId,
      `OAuth refresh session exceeded; revoking family ${record.familyId}`,
      'Session expired. Log in again.',
    );
  }
  const mismatch = mismatchReason(record, match);
  if (mismatch !== undefined) {
    await ignoreRefreshStoreError(store.release(digest));
    return stop(invalidGrant(mismatch));
  }
  return { ok: true, value: { record, upstreamRefresh } };
}

function decryptStoredRefresh(
  refresh: OAuthRefreshPolicy,
  digest: string,
  record: RefreshStoreRecord,
): string | undefined {
  try {
    return decryptRefreshToken(
      decodeStoreKey(refresh.key.expose()),
      record.encryptedRefreshToken,
      cipherContext(digest, record),
    );
  } catch (error) {
    if (!(error instanceof RefreshCryptoError)) throw error;
    return undefined;
  }
}

async function rotateRefreshGrant(input: {
  config: McpHttpConfig;
  store: RefreshStore;
  digest: string;
  record: RefreshStoreRecord;
  upstreamRefresh: string;
  refresh: OAuthRefreshPolicy;
  nowMs: number;
}): Promise<TokenEndpointResult> {
  const rotated = await refreshUpstream(
    input.config,
    input.store,
    input.digest,
    input.upstreamRefresh,
  );
  if (!rotated.ok) return rotated.error;
  if (!rotated.value.refresh_token) {
    await ignoreRefreshStoreError(input.store.delete(input.digest));
    return invalidGrant('Upstream refresh did not rotate the refresh token');
  }

  const minted = mintRotatedAccessToken(input, rotated.value);
  if (!minted) {
    await ignoreRefreshStoreError(input.store.delete(input.digest));
    return invalidGrant('Upstream Lightdash credential expired before broker token issuance');
  }

  const next = mintRefreshHandle();
  const stored = await storeRotatedHandle(input, rotated.value.refresh_token, next.digest);
  if (!stored.ok) return stored.error;
  return {
    status: 200,
    body: {
      access_token: minted.accessToken,
      token_type: 'Bearer',
      expires_in: minted.expiresIn,
      refresh_token: next.token,
      scope: input.record.scope,
    },
  };
}

export function cappedExpiryMs(
  nowMs: number,
  firstIssuedAtMs: number,
  refresh: { maxSessionSeconds: number },
  upstreamExpiresIn: number | undefined,
): number {
  const upstreamEnd = nowMs + (upstreamExpiresIn ?? 3600) * 1000;
  return Math.min(upstreamEnd, sessionEndMs(firstIssuedAtMs, refresh.maxSessionSeconds));
}

async function consumeOrUnavailable(
  store: RefreshStore,
  digest: string,
): Promise<ConsumeResult | undefined> {
  try {
    return await store.consume(digest);
  } catch (error) {
    if (error instanceof RefreshStoreError) return undefined;
    throw error;
  }
}

async function refreshUpstream(
  config: McpHttpConfig,
  store: RefreshStore,
  digest: string,
  upstreamRefresh: string,
): Promise<Step<RotatedUpstream>> {
  try {
    return { ok: true, value: await refreshLightdashAccessToken(config, upstreamRefresh) };
  } catch (error) {
    if (isRetryableLightdashTokenError(error)) {
      await ignoreRefreshStoreError(store.release(digest));
      return stop(unavailable('Upstream token refresh is unavailable'));
    }
    if (error instanceof LightdashTokenRequestError) {
      await ignoreRefreshStoreError(store.delete(digest));
      return stop(invalidGrant('Upstream refresh was rejected'));
    }
    throw error;
  }
}

function mintRotatedAccessToken(
  input: {
    config: McpHttpConfig;
    record: {
      clientId: string;
      resource: string;
      scope?: string;
      firstIssuedAtMs: number;
    };
    refresh: { maxSessionSeconds: number };
    nowMs: number;
  },
  rotated: { access_token: string; expires_in?: number },
): { accessToken: string; expiresIn: number } | undefined {
  try {
    return mintMcpAccessToken(input.config, {
      lightdashAccessToken: rotated.access_token,
      clientId: input.record.clientId,
      resource: input.record.resource,
      scope: input.record.scope,
      expiresAtMs: cappedExpiryMs(
        input.nowMs,
        input.record.firstIssuedAtMs,
        input.refresh,
        rotated.expires_in,
      ),
    });
  } catch (error) {
    if (!(error instanceof McpAccessTokenExpiredError)) throw error;
    return undefined;
  }
}

async function storeRotatedHandle(
  input: {
    store: RefreshStore;
    record: RefreshStoreRecord;
    refresh: OAuthRefreshPolicy;
  },
  upstreamRefreshToken: string,
  digest: string,
): Promise<Step<void>> {
  try {
    await input.store.put(
      digest,
      newRecord(
        {
          clientId: input.record.clientId,
          resource: input.record.resource,
          scope: input.record.scope,
        },
        input.refresh,
        upstreamRefreshToken,
        {
          handleDigest: digest,
          familyId: input.record.familyId,
          firstIssuedAtMs: input.record.firstIssuedAtMs,
        },
      ),
    );
    return { ok: true, value: undefined };
  } catch (error) {
    if (!(error instanceof RefreshStoreError)) throw error;
    console.error(
      `Rotated Lightdash refresh token could not be stored; family ${input.record.familyId} must sign in again`,
    );
    return stop(invalidGrant('Refresh token could not be stored'));
  }
}

function newRecord(
  issued: { clientId: string; resource: string; scope?: string },
  refresh: OAuthRefreshPolicy,
  upstreamRefreshToken: string,
  stored: { handleDigest: string; familyId: string; firstIssuedAtMs: number },
): RefreshStoreRecord {
  return {
    familyId: stored.familyId,
    firstIssuedAtMs: stored.firstIssuedAtMs,
    clientId: issued.clientId,
    resource: issued.resource,
    scope: issued.scope,
    encryptedRefreshToken: encryptRefreshToken(
      decodeStoreKey(refresh.key.expose()),
      upstreamRefreshToken,
      cipherContext(stored.handleDigest, {
        familyId: stored.familyId,
        clientId: issued.clientId,
        resource: issued.resource,
        scope: issued.scope,
        firstIssuedAtMs: stored.firstIssuedAtMs,
      }),
    ),
  };
}

function cipherContext(
  handleDigest: string,
  fields: Omit<RefreshCipherContext, 'handleDigest'>,
): RefreshCipherContext {
  return { handleDigest, ...fields };
}

function digestHandle(handle: string): string {
  return createHash('sha256').update(handle).digest('hex');
}

export function invalidGrant(description: string): TokenErrorResult {
  return { status: 400, body: { error: 'invalid_grant', error_description: description } };
}

export function unavailable(description: string): TokenErrorResult {
  return {
    status: 503,
    body: { error: 'temporarily_unavailable', error_description: description },
  };
}

export function unsupportedGrantType(refreshEnabled = false): TokenErrorResult {
  return {
    status: 400,
    body: {
      error: 'unsupported_grant_type',
      error_description: refreshEnabled
        ? 'Only authorization_code and refresh_token are supported'
        : 'Only authorization_code is supported',
    },
  };
}

/** A store error asks the client to retry. A completed revoke is `invalid_grant`. */
async function revokeAndReject(
  store: RefreshStore,
  familyId: string,
  warning: string,
  description: string,
): Promise<Step<never>> {
  console.warn(warning);
  try {
    await store.revokeFamily(familyId);
  } catch (error) {
    if (error instanceof RefreshStoreError) return stop(unavailable(REFRESH_STORE_UNAVAILABLE));
    throw error;
  }
  return stop(invalidGrant(description));
}
