import { decodeStoreKey } from '../../config/oauth-store-key.js';
import { requirePublicUrl } from '../../config/public-url.js';

import { decodeGrantToken, encodeGrantToken, GrantTokenError, newGrantId } from './grant-token.js';
import { lightdashTokenOutcome, refreshLightdashAccessToken } from './lightdash-token.js';
import { McpAccessTokenExpiredError, mintMcpAccessToken } from './mcp-access-token.js';
import { decryptRefreshToken, encryptRefreshToken, RefreshCryptoError } from './refresh-crypto.js';
import { claimGrant, commitGrant, endGrant, releaseGrant } from './refresh-grant-state.js';
import { ignoreRefreshStoreError, RefreshStoreError, sessionEndMs } from './refresh-store.js';

import type { McpHttpConfig, OAuthRefreshPolicy } from '../../config/load-mcp-config.js';
import type { GrantTokenPayload } from './grant-token.js';
import type { IssuedAuthorizationCode } from './pending-store.js';
import type { RefreshCipherContext } from './refresh-crypto.js';
import type {
  ClaimDecision,
  CommitDecision,
  EndReason,
  OAuthClientKind,
  RefreshGrant,
} from './refresh-grant-state.js';
import type { GrantStep, GrantUpdate, RefreshStore } from './refresh-store.js';

const INVALID_REFRESH_TOKEN = 'Invalid refresh token';
const REFRESH_STORE_UNAVAILABLE = 'Refresh store is unavailable';
/** Longer than the Lightdash token timeout, so a live refresh is never reclaimed as abandoned. */
const REFRESH_LEASE_MS = 60_000;

/** Conservative upstream access lifetime when Lightdash omits `expires_in`. */
export const DEFAULT_UPSTREAM_ACCESS_SECONDS = 3600;

export interface TokenErrorResult {
  status: number;
  body: { error: string; error_description: string };
}

interface TokenEndpointResult {
  status: number;
  body: Record<string, number | string | undefined>;
}

type AttachRefreshResult = { ok: false } | { ok: true; refreshToken?: string };

/** Whether the current client policy still admits this client kind and id. */
export type ClientAdmission = (kind: OAuthClientKind, clientId: string) => boolean;

interface RotatedUpstream {
  refresh_token?: string;
  access_token: string;
  expires_in?: number;
}

interface GrantEnvironment {
  refresh: OAuthRefreshPolicy;
  key: Buffer;
  /** Token namespace: a token minted for one deployment is rejected by another. */
  namespace: string;
}

type BoundFields = Pick<RefreshGrant, 'clientId' | 'clientKind' | 'expiresAtMs' | 'resource'>;

function grantEnvironment(config: McpHttpConfig, refresh: OAuthRefreshPolicy): GrantEnvironment {
  return {
    refresh,
    key: decodeStoreKey(refresh.key.expose()),
    namespace: requirePublicUrl(config, 'OAuth issuer'),
  };
}

/**
 * Until the expiry step adds an inactivity setting, the idle window spans the whole
 * session cap, so the absolute expiry always ends the grant first.
 */
function idleTimeoutMs(refresh: OAuthRefreshPolicy): number {
  return refresh.maxSessionSeconds * 1000;
}

/**
 * Stores a new grant from a code exchange and returns its refresh token (generation 0).
 * `ok: false` means the store was unavailable; the code stays consumed.
 */
export async function attachRefreshToken(input: {
  config: McpHttpConfig;
  refreshStore: RefreshStore;
  issued: IssuedAuthorizationCode;
  clientKind: OAuthClientKind;
  nowMs: number;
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
  const { key, namespace } = grantEnvironment(input.config, refresh);
  const grantId = newGrantId();
  const bound: BoundFields = {
    clientId: input.issued.clientId,
    clientKind: input.clientKind,
    resource: input.issued.resource,
    expiresAtMs: sessionEndMs(input.nowMs, refresh.maxSessionSeconds),
  };
  const grant: RefreshGrant = {
    id: grantId,
    generation: 0,
    ...bound,
    encryptedRefreshToken: encryptRefreshToken(key, upstream, cipherContext(grantId, 0, bound)),
    idleExpiresAtMs: input.nowMs + idleTimeoutMs(refresh),
    state: { status: 'active' },
  };
  try {
    await input.refreshStore.insert(grant);
  } catch (error) {
    if (error instanceof RefreshStoreError) return { ok: false };
    throw error;
  }
  return {
    ok: true,
    refreshToken: encodeGrantToken(key, { grantId, generation: 0 }, namespace),
  };
}

export async function handleRefreshTokenGrant(input: {
  config: McpHttpConfig;
  refreshStore: RefreshStore;
  refreshToken: string;
  resource: string;
  clientId: string;
  clientAdmitted: ClientAdmission;
  nowMs?: number;
}): Promise<TokenEndpointResult> {
  const refresh = input.config.oauthRefresh;
  if (!refresh) return unsupportedGrantType();

  const env = grantEnvironment(input.config, refresh);
  const presented = decodePresentedToken(env, input.refreshToken);
  if (!presented) return invalidGrant(INVALID_REFRESH_TOKEN);

  const nowMs = input.nowMs ?? Date.now();
  const claimed = await transactOrUnavailable(input.refreshStore, presented.grantId, (current) => {
    const decision = claimGrant(current, {
      generation: presented.generation,
      clientId: input.clientId,
      resource: input.resource,
      clientAdmitted:
        current !== undefined && input.clientAdmitted(current.clientKind, current.clientId),
      nowMs,
      refreshTimeoutMs: REFRESH_LEASE_MS,
    });
    return { update: claimUpdate(decision), result: decision };
  });
  if (claimed === undefined) return unavailable(REFRESH_STORE_UNAVAILABLE);
  if (claimed.kind !== 'claimed') return claimRejection(claimed);

  return rotateGrant({
    config: input.config,
    store: input.refreshStore,
    env,
    grant: claimed.grant,
    nowMs,
  });
}

function decodePresentedToken(env: GrantEnvironment, token: string): GrantTokenPayload | undefined {
  try {
    return decodeGrantToken(env.key, token, env.namespace);
  } catch (error) {
    if (error instanceof GrantTokenError) return undefined;
    throw error;
  }
}

/** Runs the claimed grant through the upstream exchange and commits the next generation. */
async function rotateGrant(input: {
  config: McpHttpConfig;
  store: RefreshStore;
  env: GrantEnvironment;
  grant: RefreshGrant;
  nowMs: number;
}): Promise<TokenEndpointResult> {
  const { grant, env } = input;
  const upstreamRefresh = decryptGrantRefresh(env.key, grant);
  if (upstreamRefresh === undefined) {
    console.warn('OAuth refresh token could not be decrypted; ending grant');
    await endQuietly(input.store, grant.id, 'unusable');
    return invalidGrant(INVALID_REFRESH_TOKEN);
  }

  const exchanged = await exchangeUpstream(input, grant, upstreamRefresh);
  if (!exchanged.ok) return exchanged.response;
  const rotated = exchanged.rotated;

  const minted = mintRotatedAccessToken(input, rotated);
  if (!minted) {
    // The rotated upstream credential cannot be served, so it is dropped with the grant.
    await endQuietly(input.store, grant.id, 'unusable');
    return invalidGrant('Upstream Lightdash credential expired before broker token issuance');
  }

  // RFC 6749 §6: Lightdash MAY omit a new refresh token; keep the current one.
  const nextGeneration = grant.generation + 1;
  const nextUpstream = rotated.refresh_token ?? upstreamRefresh;
  const committed = await commitRotation(input, nextUpstream, nextGeneration);
  if (committed === undefined) {
    return invalidGrant('Refresh token could not be stored');
  }
  if (committed.kind !== 'committed') {
    return committed.kind === 'delete'
      ? invalidGrant('Session expired. Log in again.')
      : invalidGrant('Refresh was interrupted. Log in again.');
  }

  return {
    status: 200,
    body: {
      access_token: minted.accessToken,
      token_type: 'Bearer',
      expires_in: minted.expiresIn,
      refresh_token: encodeGrantToken(
        env.key,
        { grantId: grant.id, generation: nextGeneration },
        env.namespace,
      ),
    },
  };
}

type ExchangeResult =
  { ok: false; response: TokenEndpointResult } | { ok: true; rotated: RotatedUpstream };

/** One upstream call. Any failure ends the grant, except a call Lightdash never received. */
async function exchangeUpstream(
  input: { config: McpHttpConfig; store: RefreshStore },
  grant: RefreshGrant,
  upstreamRefresh: string,
): Promise<ExchangeResult> {
  try {
    return { ok: true, rotated: await refreshLightdashAccessToken(input.config, upstreamRefresh) };
  } catch (error) {
    const outcome = lightdashTokenOutcome(error);
    if (outcome === undefined) throw error;
    return { ok: false, response: await failedExchange(input.store, grant, outcome) };
  }
}

async function failedExchange(
  store: RefreshStore,
  grant: RefreshGrant,
  outcome: NonNullable<ReturnType<typeof lightdashTokenOutcome>>,
): Promise<TokenEndpointResult> {
  if (outcome === 'not_dispatched') {
    // Lightdash never saw the request, so the credential is still valid.
    await releaseQuietly(store, grant);
    return unavailable('Upstream token refresh is unavailable');
  }
  if (outcome === 'unknown') {
    console.warn('OAuth refresh upstream outcome unknown; ending grant');
  }
  await endQuietly(
    store,
    grant.id,
    outcome === 'rejected' ? 'upstream_rejected' : 'upstream_unknown',
  );
  return invalidGrant(upstreamFailureDescription(outcome));
}

/** Undefined means the store failed; the grant is then left for the lease to expire. */
async function commitRotation(
  input: { store: RefreshStore; env: GrantEnvironment; grant: RefreshGrant; nowMs: number },
  nextUpstream: string,
  nextGeneration: number,
): Promise<CommitDecision | undefined> {
  const { grant, env } = input;
  const encrypted = encryptRefreshToken(
    env.key,
    nextUpstream,
    cipherContext(grant.id, nextGeneration, grant),
  );
  const decided = await transactOrUnavailable(input.store, grant.id, (current) => {
    const decision = commitGrant(current, grant.generation, {
      encryptedRefreshToken: encrypted,
      nowMs: input.nowMs,
      idleTimeoutMs: idleTimeoutMs(env.refresh),
    });
    return { update: commitUpdate(decision), result: decision };
  });
  if (decided === undefined) {
    console.error(`Rotated Lightdash refresh token could not be stored; grant ${grant.id} ended`);
  }
  return decided;
}

/** Access-token expiry: the earliest of the upstream token, the access cap, and the session end. */
export function cappedExpiryMs(
  nowMs: number,
  sessionEndAtMs: number,
  refresh: Pick<OAuthRefreshPolicy, 'accessMaxSeconds'>,
  upstreamExpiresIn: number | undefined,
): number {
  const upstreamEnd = nowMs + (upstreamExpiresIn ?? DEFAULT_UPSTREAM_ACCESS_SECONDS) * 1000;
  const accessCapEnd = nowMs + refresh.accessMaxSeconds * 1000;
  return Math.min(upstreamEnd, accessCapEnd, sessionEndAtMs);
}

function mintRotatedAccessToken(
  input: { config: McpHttpConfig; grant: RefreshGrant; env: GrantEnvironment; nowMs: number },
  rotated: RotatedUpstream,
): { accessToken: string; expiresIn: number } | undefined {
  try {
    return mintMcpAccessToken(input.config, {
      lightdashAccessToken: rotated.access_token,
      clientId: input.grant.clientId,
      resource: input.grant.resource,
      expiresAtMs: cappedExpiryMs(
        input.nowMs,
        input.grant.expiresAtMs,
        input.env.refresh,
        rotated.expires_in,
      ),
    });
  } catch (error) {
    if (!(error instanceof McpAccessTokenExpiredError)) throw error;
    return undefined;
  }
}

function decryptGrantRefresh(key: Buffer, grant: RefreshGrant): string | undefined {
  try {
    return decryptRefreshToken(
      key,
      grant.encryptedRefreshToken,
      cipherContext(grant.id, grant.generation, grant),
    );
  } catch (error) {
    if (!(error instanceof RefreshCryptoError)) throw error;
    return undefined;
  }
}

function cipherContext(
  grantId: string,
  generation: number,
  bound: BoundFields,
): RefreshCipherContext {
  return {
    grantId,
    generation,
    clientId: bound.clientId,
    clientKind: bound.clientKind,
    resource: bound.resource,
    expiresAtMs: bound.expiresAtMs,
  };
}

/** Runs a decision on one grant. Undefined means the store failed, not a grant decision. */
async function transactOrUnavailable<T>(
  store: RefreshStore,
  grantId: string,
  step: GrantStep<T>,
): Promise<T | undefined> {
  try {
    return await store.transact(grantId, step);
  } catch (error) {
    if (error instanceof RefreshStoreError) return undefined;
    throw error;
  }
}

function claimUpdate(decision: ClaimDecision): GrantUpdate {
  switch (decision.kind) {
    case 'claimed':
      return { kind: 'put', grant: decision.grant };
    case 'delete':
      return { kind: 'delete' };
    case 'rejected':
      return { kind: 'keep' };
    default: {
      const unreachable: never = decision;
      return unreachable;
    }
  }
}

function commitUpdate(decision: CommitDecision): GrantUpdate {
  switch (decision.kind) {
    case 'committed':
      return { kind: 'put', grant: decision.grant };
    case 'delete':
      return { kind: 'delete' };
    case 'rejected':
      return { kind: 'keep' };
    default: {
      const unreachable: never = decision;
      return unreachable;
    }
  }
}

/** A claim that did not admit the refresh. Stale generations are reuse and end the grant. */
function claimRejection(
  decision: Exclude<ClaimDecision, { kind: 'claimed' }>,
): TokenEndpointResult {
  switch (decision.kind) {
    case 'delete':
      if (decision.reason === 'expired') return invalidGrant('Session expired. Log in again.');
      if (decision.reason === 'refresh_abandoned') {
        return invalidGrant('Refresh was interrupted. Log in again.');
      }
      console.warn('OAuth refresh token reuse; ending grant');
      return invalidGrant('Refresh token has already been used');
    case 'rejected':
      return rejectedClaim(decision.reason);
    default: {
      const unreachable: never = decision;
      return unreachable;
    }
  }
}

function rejectedClaim(
  reason: Extract<ClaimDecision, { kind: 'rejected' }>['reason'],
): TokenEndpointResult {
  switch (reason) {
    case 'missing':
      return invalidGrant('Invalid or expired refresh token');
    case 'generation_ahead':
      return invalidGrant(INVALID_REFRESH_TOKEN);
    case 'binding_mismatch':
      return invalidGrant('Refresh token does not match this client or resource');
    case 'client_not_admitted':
      return invalidGrant('Client is no longer allowed to refresh');
    case 'busy':
      return unavailable('Refresh is already in progress. Retry shortly.');
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

/** Ends a grant. Store outages are ignored: the lease expires the grant on the next claim. */
async function endQuietly(store: RefreshStore, grantId: string, reason: EndReason): Promise<void> {
  await ignoreRefreshStoreError(
    store.transact(grantId, (current) => {
      const decision = endGrant(current, reason);
      return {
        update: decision.kind === 'delete' ? { kind: 'delete' } : { kind: 'keep' },
        result: undefined,
      };
    }),
  );
}

/** Hands a claimed grant back so the same credential can be used again. */
async function releaseQuietly(store: RefreshStore, grant: RefreshGrant): Promise<void> {
  await ignoreRefreshStoreError(
    store.transact(grant.id, (current) => {
      const decision = releaseGrant(current, grant.generation);
      return {
        update:
          decision.kind === 'released' ? { kind: 'put', grant: decision.grant } : { kind: 'keep' },
        result: undefined,
      };
    }),
  );
}

function upstreamFailureDescription(outcome: 'rejected' | 'unknown'): string {
  return outcome === 'rejected'
    ? 'Upstream refresh was rejected'
    : 'Upstream refresh outcome is unknown. Log in again.';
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
