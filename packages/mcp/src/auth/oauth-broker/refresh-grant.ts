import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { decodeStoreKey } from '../../config/oauth-store-key.js';

import { lightdashTokenOutcome, refreshLightdashAccessToken } from './lightdash-token.js';
import { McpAccessTokenExpiredError, mintMcpAccessToken } from './mcp-access-token.js';
import { decryptRefreshToken, encryptRefreshToken, RefreshCryptoError } from './refresh-crypto.js';
import { ignoreRefreshStoreError, RefreshStoreError, sessionEndMs } from './refresh-store.js';
import { openSealedRefreshToken, sealRefreshToken } from './sealed-refresh.js';

import type { McpHttpConfig, OAuthRefreshPolicy } from '../../config/load-mcp-config.js';
import type { IssuedAuthorizationCode } from './pending-store.js';
import type { RefreshCipherContext } from './refresh-crypto.js';
import type { ConsumeResult, RefreshStore, RefreshStoreRecord } from './refresh-store.js';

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

type AttachRefreshResult = { ok: false } | { ok: true; refreshToken?: string; familyId?: string };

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
 * `ok: false` means the store was unavailable; the code stays consumed and the client signs
 * in again. `familyId` is the id already recorded in the code's replay marker.
 */
export async function attachRefreshToken(input: {
  config: McpHttpConfig;
  refreshStore?: RefreshStore;
  issued: IssuedAuthorizationCode;
  nowMs: number;
  familyId?: string;
}): Promise<AttachRefreshResult> {
  const refresh = input.config.oauthRefresh;
  if (!refresh) return { ok: true };
  const upstream = input.issued.lightdashRefreshToken;
  if (!upstream) {
    console.warn(
      'Lightdash token response did not include a refresh_token; MCP refresh was not issued',
    );
    return { ok: true };
  }
  if (refresh.kind === 'sealed') {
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
  if (!input.refreshStore) return { ok: true };

  const minted = mintRefreshHandle();
  const familyId = input.familyId ?? randomUUID();
  try {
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
  return { ok: true, refreshToken: minted.token, familyId };
}

async function handleSealedRefreshTokenGrant(input: {
  config: McpHttpConfig;
  refresh: RefreshLifetimePolicy;
  refreshToken: string;
  match: RefreshGrantMatcher;
  nowMs: number;
}): Promise<TokenEndpointResult> {
  const opened = openSealedRefreshToken(input.config, input.refreshToken);
  if (!opened) return invalidGrant(INVALID_REFRESH_TOKEN);

  const mismatch = mismatchReason(opened, input.match);
  if (mismatch !== undefined) return mismatch;
  if (input.nowMs >= sessionEndMs(opened.firstIssuedAtMs, input.refresh.maxSessionSeconds)) {
    return invalidGrant('Session expired. Log in again.');
  }

  let rotated: RotatedUpstream;
  try {
    rotated = await refreshLightdashAccessToken(input.config, opened.upstreamRefresh);
  } catch (error) {
    // A sealed token has no server-side state to mark uncertain, so only a request that
    // provably never reached Lightdash may be retried with the same token (RFC §5).
    const outcome = lightdashTokenOutcome(error);
    if (outcome === undefined) throw error;
    if (outcome === 'not_dispatched') return unavailable('Upstream token refresh is unavailable');
    return invalidGrant(upstreamFailureDescription(outcome));
  }
  if (!rotatesRefreshToken(rotated, opened.upstreamRefresh)) {
    return invalidGrant(NOT_ROTATED);
  }

  const minted = mintRotatedAccessToken(
    {
      config: input.config,
      record: opened,
      scope: input.match.scope ?? opened.scope,
      refresh: input.refresh,
      nowMs: input.nowMs,
    },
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
      refresh_token: sealRefreshToken(input.config, {
        ...opened,
        upstreamRefresh: rotated.refresh_token,
      }),
      scope: input.match.scope ?? opened.scope,
    },
  };
}

/**
 * What a refresh request must match. `resource` is already canonical and allowed.
 * `scope`, when set, is the requested narrowing (RFC 6749 §6); it never widens the grant.
 */
interface RefreshGrantMatcher {
  resource: string;
  clientId: string;
  scope?: string;
}

interface RefreshLifetimePolicy {
  maxSessionSeconds: number;
  accessMaxSeconds?: number;
}

const NOT_ROTATED = 'Upstream refresh did not rotate the refresh token';

/** A response is a rotation only when it carries a new, different refresh token (RFC §5). */
function rotatesRefreshToken(
  rotated: RotatedUpstream,
  previous: string,
): rotated is RotatedUpstream & { refresh_token: string } {
  return rotated.refresh_token !== undefined && rotated.refresh_token !== previous;
}

function upstreamFailureDescription(outcome: 'rejected' | 'unknown'): string {
  return outcome === 'rejected'
    ? 'Upstream refresh was rejected'
    : 'Upstream refresh outcome is unknown. Log in again.';
}

/** Space-delimited scope tokens, unique and sorted, for subset checks. */
function scopeTokens(scope: string | undefined): string[] {
  if (!scope) return [];
  return [...new Set(scope.split(' ').filter((token) => token.length > 0))].sort();
}

/**
 * Validates a requested refresh scope against the original grant.
 * Returns the canonical requested scope, undefined when none was requested,
 * or an `invalid_scope` error when it asks for anything not originally granted.
 */
export function narrowRefreshScope(
  requested: string | undefined,
  granted: string | undefined,
): { ok: false; error: TokenErrorResult } | { ok: true; scope?: string } {
  if (requested === undefined) return { ok: true };
  const tokens = scopeTokens(requested);
  const allowed = new Set(scopeTokens(granted));
  if (tokens.length === 0 || tokens.some((token) => !allowed.has(token))) {
    return {
      ok: false,
      error: {
        status: 400,
        body: {
          error: 'invalid_scope',
          error_description: 'Requested scope exceeds the original grant',
        },
      },
    };
  }
  return { ok: true, scope: tokens.join(' ') };
}

export async function handleRefreshTokenGrant(input: {
  config: McpHttpConfig;
  refreshStore?: RefreshStore;
  refreshToken: string;
  resource: string;
  clientId: string;
  /** Raw requested `scope`, validated against the stored grant before any upstream call. */
  scope?: string;
  nowMs?: number;
}): Promise<TokenEndpointResult> {
  const refresh = input.config.oauthRefresh;
  if (!refresh) return unsupportedGrantType();

  const nowMs = input.nowMs ?? Date.now();
  const match: RefreshGrantMatcher = {
    resource: input.resource,
    clientId: input.clientId,
    scope: input.scope,
  };
  if (refresh.kind === 'sealed') {
    return handleSealedRefreshTokenGrant({
      config: input.config,
      refresh,
      refreshToken: input.refreshToken,
      match,
      nowMs,
    });
  }
  if (!input.refreshStore) return unavailable(REFRESH_STORE_UNAVAILABLE);

  const digest = digestOfRefreshToken(input.refreshToken);
  if (!digest) return invalidGrant(INVALID_REFRESH_TOKEN);

  const taken = await takeUsableRecord(input.refreshStore, digest, refresh, match, nowMs);
  if (!taken.ok) return taken.error;
  return rotateRefreshGrant({
    config: input.config,
    store: input.refreshStore,
    digest,
    record: taken.value.record,
    scope: match.scope ?? taken.value.record.scope,
    upstreamRefresh: taken.value.upstreamRefresh,
    refresh,
    nowMs,
  });
}

/**
 * Exact client and resource binding, then scope narrowing. Identical errors for a wrong
 * client and a wrong resource would also be acceptable; distinct ones aid debugging and
 * reveal nothing the caller does not already hold (the token).
 */
function mismatchReason(
  record: { clientId: string; resource: string; scope?: string },
  match: RefreshGrantMatcher,
): TokenErrorResult | undefined {
  if (record.clientId !== match.clientId) return invalidGrant('client_id mismatch');
  if (record.resource !== match.resource) return invalidGrant('resource mismatch');
  const narrowed = narrowRefreshScope(match.scope, record.scope);
  return narrowed.ok ? undefined : narrowed.error;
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
  if (nowMs >= sessionEndMs(record.firstIssuedAtMs, refresh.maxSessionSeconds)) {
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
    return stop(mismatch);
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
  /** Scope for the new access token: the requested narrowing or the original grant. */
  scope?: string;
  upstreamRefresh: string;
  refresh: OAuthRefreshPolicy;
  nowMs: number;
}): Promise<TokenEndpointResult> {
  const rotated = await refreshUpstream(input.config, input.store, input.digest, input.record, {
    upstreamRefresh: input.upstreamRefresh,
  });
  if (!rotated.ok) return rotated.error;
  if (!rotatesRefreshToken(rotated.value, input.upstreamRefresh)) {
    await revokeQuietly(input.store, input.record.familyId);
    return invalidGrant(NOT_ROTATED);
  }

  const minted = mintRotatedAccessToken(input, rotated.value);
  if (!minted) {
    await revokeQuietly(input.store, input.record.familyId);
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
      scope: input.scope,
    },
  };
}

/** Conservative upstream access lifetime when Lightdash omits `expires_in`. */
export const DEFAULT_UPSTREAM_ACCESS_SECONDS = 3600;
/** Default independent cap for access tokens of refresh-enabled grants (RFC §3.1). */
export const DEFAULT_OAUTH_ACCESS_MAX_SECONDS = 900;

/**
 * Access-token expiry for a refresh-enabled grant: the earliest of the upstream token's
 * expiry (measured from when the exchange started), the immutable session end, and the
 * independent access cap.
 */
export function cappedExpiryMs(
  nowMs: number,
  firstIssuedAtMs: number,
  refresh: RefreshLifetimePolicy,
  upstreamExpiresIn: number | undefined,
): number {
  const upstreamEnd = nowMs + (upstreamExpiresIn ?? DEFAULT_UPSTREAM_ACCESS_SECONDS) * 1000;
  const accessCapEnd =
    nowMs + (refresh.accessMaxSeconds ?? DEFAULT_OAUTH_ACCESS_MAX_SECONDS) * 1000;
  return Math.min(
    upstreamEnd,
    accessCapEnd,
    sessionEndMs(firstIssuedAtMs, refresh.maxSessionSeconds),
  );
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

/**
 * Calls Lightdash once. Only a request that provably never reached Lightdash releases the
 * handle for a retry. A definitive rejection or an unknown outcome (timeout, reset, 429,
 * 5xx, malformed success) terminates the family: retrying could replay a refresh token that
 * Lightdash already rotated (RFC §4.4, §5).
 */
async function refreshUpstream(
  config: McpHttpConfig,
  store: RefreshStore,
  digest: string,
  record: RefreshStoreRecord,
  input: { upstreamRefresh: string },
): Promise<Step<RotatedUpstream>> {
  try {
    return { ok: true, value: await refreshLightdashAccessToken(config, input.upstreamRefresh) };
  } catch (error) {
    const outcome = lightdashTokenOutcome(error);
    if (outcome === undefined) throw error;
    if (outcome === 'not_dispatched') {
      await ignoreRefreshStoreError(store.release(digest));
      return stop(unavailable('Upstream token refresh is unavailable'));
    }
    if (outcome === 'unknown') {
      console.warn(`OAuth refresh upstream outcome unknown; ending family ${record.familyId}`);
    }
    await revokeQuietly(store, record.familyId);
    return stop(invalidGrant(upstreamFailureDescription(outcome)));
  }
}

async function revokeQuietly(store: RefreshStore, familyId: string): Promise<void> {
  await ignoreRefreshStoreError(store.revokeFamily(familyId));
}

function mintRotatedAccessToken(
  input: {
    config: McpHttpConfig;
    record: {
      clientId: string;
      resource: string;
      firstIssuedAtMs: number;
    };
    scope?: string;
    refresh: RefreshLifetimePolicy;
    nowMs: number;
  },
  rotated: { access_token: string; expires_in?: number },
): { accessToken: string; expiresIn: number } | undefined {
  try {
    return mintMcpAccessToken(input.config, {
      lightdashAccessToken: rotated.access_token,
      clientId: input.record.clientId,
      resource: input.record.resource,
      scope: input.scope,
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
