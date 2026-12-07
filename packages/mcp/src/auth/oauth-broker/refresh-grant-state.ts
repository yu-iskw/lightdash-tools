/**
 * Refresh-grant lifecycle as pure transitions.
 *
 * One record per authorization grant, constant size. The functions decide the
 * next state; storage, token encoding, and the upstream exchange live elsewhere.
 * A deleted grant has no record. Callers must never write a claimed or committed
 * grant back with an upsert, so a stale worker cannot recreate a deleted grant.
 */

/** How the client was admitted: operator config, or dynamic registration. */
export type OAuthClientKind = 'dynamic' | 'managed';

export type GrantState = { status: 'active' } | { status: 'refreshing'; startedAtMs: number };

export interface RefreshGrant {
  id: string;
  /** Advances by one on every committed rotation. */
  generation: number;
  clientId: string;
  clientKind: OAuthClientKind;
  resource: string;
  /** Current upstream Lightdash refresh credential only, encrypted by the caller. */
  encryptedRefreshToken: string;
  /** Absolute expiry, fixed at issuance. */
  expiresAtMs: number;
  /** Inactivity expiry, slides on each committed rotation. */
  idleExpiresAtMs: number;
  state: GrantState;
}

export interface ClaimRequest {
  /** Generation carried by the already-authenticated refresh token. */
  generation: number;
  clientId: string;
  resource: string;
  /** Current client-policy result for this grant's client. */
  clientAdmitted: boolean;
  nowMs: number;
  /** A refreshing grant older than this is abandoned and must be deleted. */
  refreshTimeoutMs: number;
}

export type ClaimDecision =
  | {
      kind: 'rejected';
      reason: 'binding_mismatch' | 'busy' | 'client_not_admitted' | 'generation_ahead' | 'missing';
    }
  | { kind: 'claimed'; grant: RefreshGrant }
  | { kind: 'delete'; reason: 'expired' | 'refresh_abandoned' | 'stale_generation' };

export interface CommitInput {
  encryptedRefreshToken: string;
  nowMs: number;
  /** Inactivity window applied from this commit. */
  idleTimeoutMs: number;
}

export type CommitDecision =
  | { kind: 'committed'; grant: RefreshGrant }
  | { kind: 'delete'; reason: 'expired' }
  | { kind: 'rejected'; reason: 'missing' | 'not_refreshing' | 'stale_generation' };

/**
 * Why a grant ends. `upstream_*` means Lightdash saw the request. `unusable` means the
 * stored or rotated credential cannot be served (integrity failure, or no usable token).
 * `revoked` is RFC 7009.
 */
export type EndReason = 'revoked' | 'unusable' | 'upstream_rejected' | 'upstream_unknown';

export type EndDecision =
  { kind: 'delete'; reason: EndReason } | { kind: 'rejected'; reason: 'missing' };

export type ReleaseDecision =
  | { kind: 'rejected'; reason: 'missing' | 'not_refreshing' | 'stale_generation' }
  | { kind: 'released'; grant: RefreshGrant };

/** Effective expiry is the earlier of the absolute and inactivity limits. */
export function effectiveExpiresAtMs(grant: RefreshGrant): number {
  return Math.min(grant.expiresAtMs, grant.idleExpiresAtMs);
}

export function isGrantExpired(grant: RefreshGrant, nowMs: number): boolean {
  return nowMs >= effectiveExpiresAtMs(grant);
}

/**
 * Decide whether a refresh request may claim the grant.
 * Order: expiry, replay of an older generation, then bindings, then state.
 * Bindings are checked before any state changes, so a wrong client or resource
 * leaves the grant unchanged.
 */
export function claimGrant(grant: RefreshGrant | undefined, request: ClaimRequest): ClaimDecision {
  if (grant === undefined) return { kind: 'rejected', reason: 'missing' };
  if (isGrantExpired(grant, request.nowMs)) return { kind: 'delete', reason: 'expired' };
  if (request.generation < grant.generation) return { kind: 'delete', reason: 'stale_generation' };
  if (request.generation > grant.generation)
    return { kind: 'rejected', reason: 'generation_ahead' };
  if (request.clientId !== grant.clientId || request.resource !== grant.resource) {
    return { kind: 'rejected', reason: 'binding_mismatch' };
  }
  if (!request.clientAdmitted) return { kind: 'rejected', reason: 'client_not_admitted' };

  if (grant.state.status === 'refreshing') {
    const abandoned = request.nowMs >= grant.state.startedAtMs + request.refreshTimeoutMs;
    return abandoned
      ? { kind: 'delete', reason: 'refresh_abandoned' }
      : { kind: 'rejected', reason: 'busy' };
  }

  return {
    kind: 'claimed',
    grant: { ...grant, state: { status: 'refreshing', startedAtMs: request.nowMs } },
  };
}

/**
 * Decide whether an upstream success may commit the next generation.
 * Only a refreshing grant with the expected generation commits. The result is
 * a conditional update of the existing grant, never an insert.
 */
export function commitGrant(
  grant: RefreshGrant | undefined,
  expectedGeneration: number,
  input: CommitInput,
): CommitDecision {
  if (grant === undefined) return { kind: 'rejected', reason: 'missing' };
  if (grant.generation !== expectedGeneration)
    return { kind: 'rejected', reason: 'stale_generation' };
  if (grant.state.status !== 'refreshing') return { kind: 'rejected', reason: 'not_refreshing' };
  if (isGrantExpired(grant, input.nowMs)) return { kind: 'delete', reason: 'expired' };

  return {
    kind: 'committed',
    grant: {
      ...grant,
      generation: grant.generation + 1,
      encryptedRefreshToken: input.encryptedRefreshToken,
      idleExpiresAtMs: input.nowMs + input.idleTimeoutMs,
      state: { status: 'active' },
    },
  };
}

/**
 * Hands a claimed grant back unchanged. Only for an upstream call that provably
 * never reached Lightdash, so the same credential is still valid.
 */
export function releaseGrant(
  grant: RefreshGrant | undefined,
  expectedGeneration: number,
): ReleaseDecision {
  if (grant === undefined) return { kind: 'rejected', reason: 'missing' };
  if (grant.generation !== expectedGeneration)
    return { kind: 'rejected', reason: 'stale_generation' };
  if (grant.state.status !== 'refreshing') return { kind: 'rejected', reason: 'not_refreshing' };
  return { kind: 'released', grant: { ...grant, state: { status: 'active' } } };
}

/**
 * Terminal decision for a grant whose operation failed or was revoked.
 * Any state moves to deleted, which is terminal.
 */
export function endGrant(grant: RefreshGrant | undefined, reason: EndReason): EndDecision {
  if (grant === undefined) return { kind: 'rejected', reason: 'missing' };
  return { kind: 'delete', reason };
}
