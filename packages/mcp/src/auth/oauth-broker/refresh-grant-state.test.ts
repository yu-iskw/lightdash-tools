import { describe, expect, it } from 'vitest';

import {
  type ClaimRequest,
  type RefreshGrant,
  claimGrant,
  commitGrant,
  endGrant,
  isGrantExpired,
  releaseGrant,
} from './refresh-grant-state.js';

const T0 = 1_000_000;
const ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
const IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 60_000;

function activeGrant(overrides: Partial<RefreshGrant> = {}): RefreshGrant {
  return {
    id: 'grant-1',
    generation: 0,
    clientId: 'client-a',
    clientKind: 'dynamic',
    resource: 'https://mcp.example.com/content-reader/v1/mcp',
    encryptedRefreshToken: 'enc-0',
    expiresAtMs: T0 + ABSOLUTE_MS,
    idleExpiresAtMs: T0 + IDLE_MS,
    state: { status: 'active' },
    ...overrides,
  };
}

function request(overrides: Partial<ClaimRequest> = {}): ClaimRequest {
  return {
    generation: 0,
    clientId: 'client-a',
    resource: 'https://mcp.example.com/content-reader/v1/mcp',
    clientAdmitted: true,
    nowMs: T0 + 1000,
    refreshTimeoutMs: REFRESH_TIMEOUT_MS,
    ...overrides,
  };
}

function refreshingGrant(startedAtMs: number, generation = 0): RefreshGrant {
  return activeGrant({ generation, state: { status: 'refreshing', startedAtMs } });
}

describe('isGrantExpired', () => {
  it('uses the earlier of the absolute and inactivity limits', () => {
    const grant = activeGrant({ expiresAtMs: T0 + 100, idleExpiresAtMs: T0 + 50 });
    expect(isGrantExpired(grant, T0 + 49)).toBe(false);
    expect(isGrantExpired(grant, T0 + 50)).toBe(true);
  });
});

describe('claimGrant', () => {
  it('rejects a missing grant without creating one', () => {
    expect(claimGrant(undefined, request())).toEqual({ kind: 'rejected', reason: 'missing' });
  });

  it('deletes an expired grant by absolute expiry', () => {
    const grant = activeGrant({ expiresAtMs: T0 + 500 });
    expect(claimGrant(grant, request({ nowMs: T0 + 500 }))).toEqual({
      kind: 'delete',
      reason: 'expired',
    });
  });

  it('deletes an expired grant by inactivity expiry', () => {
    const grant = activeGrant({ idleExpiresAtMs: T0 + 500 });
    expect(claimGrant(grant, request({ nowMs: T0 + 900 }))).toEqual({
      kind: 'delete',
      reason: 'expired',
    });
  });

  it('deletes on replay of an older generation even when bindings are also wrong', () => {
    const grant = activeGrant({ generation: 2 });
    expect(claimGrant(grant, request({ generation: 1, clientId: 'other' }))).toEqual({
      kind: 'delete',
      reason: 'stale_generation',
    });
  });

  it('rejects a generation ahead of the grant without deleting it', () => {
    const grant = activeGrant({ generation: 1 });
    expect(claimGrant(grant, request({ generation: 2 }))).toEqual({
      kind: 'rejected',
      reason: 'generation_ahead',
    });
  });

  it('rejects a wrong client without changing the grant', () => {
    const grant = activeGrant();
    expect(claimGrant(grant, request({ clientId: 'client-b' }))).toEqual({
      kind: 'rejected',
      reason: 'binding_mismatch',
    });
  });

  it('rejects a wrong resource without changing the grant', () => {
    const grant = activeGrant();
    expect(claimGrant(grant, request({ resource: 'https://other/mcp' }))).toEqual({
      kind: 'rejected',
      reason: 'binding_mismatch',
    });
  });

  it('rejects a client the current policy no longer admits', () => {
    const grant = activeGrant();
    expect(claimGrant(grant, request({ clientAdmitted: false }))).toEqual({
      kind: 'rejected',
      reason: 'client_not_admitted',
    });
  });

  it('claims an active grant into refreshing with the same generation', () => {
    const grant = activeGrant();
    const decision = claimGrant(grant, request({ nowMs: T0 + 1000 }));
    expect(decision).toEqual({
      kind: 'claimed',
      grant: { ...grant, state: { status: 'refreshing', startedAtMs: T0 + 1000 } },
    });
  });

  it('rejects a second current-generation request while refreshing as busy', () => {
    const grant = refreshingGrant(T0);
    expect(claimGrant(grant, request({ nowMs: T0 + 1000 }))).toEqual({
      kind: 'rejected',
      reason: 'busy',
    });
  });

  it('deletes a refreshing grant whose operation exceeded the timeout', () => {
    const grant = refreshingGrant(T0);
    expect(claimGrant(grant, request({ nowMs: T0 + REFRESH_TIMEOUT_MS }))).toEqual({
      kind: 'delete',
      reason: 'refresh_abandoned',
    });
  });
});

describe('commitGrant', () => {
  const commitInput = { encryptedRefreshToken: 'enc-1', nowMs: T0 + 5000, idleTimeoutMs: IDLE_MS };

  it('rejects a missing grant and never inserts one', () => {
    expect(commitGrant(undefined, 0, commitInput)).toEqual({ kind: 'rejected', reason: 'missing' });
  });

  it('rejects a commit whose expected generation is no longer current', () => {
    const grant = refreshingGrant(T0, 3);
    expect(commitGrant(grant, 2, commitInput)).toEqual({
      kind: 'rejected',
      reason: 'stale_generation',
    });
  });

  it('rejects a commit against a grant that was never claimed', () => {
    expect(commitGrant(activeGrant(), 0, commitInput)).toEqual({
      kind: 'rejected',
      reason: 'not_refreshing',
    });
  });

  it('deletes a grant that expired while the upstream exchange was in flight', () => {
    const grant = refreshingGrant(T0);
    expect(commitGrant(grant, 0, { ...commitInput, nowMs: T0 + IDLE_MS })).toEqual({
      kind: 'delete',
      reason: 'expired',
    });
  });

  it('commits the next generation with the new credential and a slid idle window', () => {
    const grant = refreshingGrant(T0);
    const decision = commitGrant(grant, 0, commitInput);
    expect(decision).toEqual({
      kind: 'committed',
      grant: {
        ...grant,
        generation: 1,
        encryptedRefreshToken: 'enc-1',
        idleExpiresAtMs: T0 + 5000 + IDLE_MS,
        state: { status: 'active' },
      },
    });
  });

  it('keeps the absolute expiry fixed across commits', () => {
    const grant = refreshingGrant(T0);
    const decision = commitGrant(grant, 0, commitInput);
    expect(decision.kind).toBe('committed');
    if (decision.kind !== 'committed') throw new Error('expected a commit');
    expect(decision.grant.expiresAtMs).toBe(grant.expiresAtMs);
  });
});

describe('releaseGrant', () => {
  it('returns a refreshing grant to active at the same generation', () => {
    expect(releaseGrant(refreshingGrant(T0), 0)).toEqual({
      kind: 'released',
      grant: { ...refreshingGrant(T0), state: { status: 'active' } },
    });
  });

  it('rejects a release for a stale generation, an active grant, or a missing grant', () => {
    expect(releaseGrant(refreshingGrant(T0), 1)).toEqual({
      kind: 'rejected',
      reason: 'stale_generation',
    });
    expect(releaseGrant(activeGrant(), 0)).toEqual({ kind: 'rejected', reason: 'not_refreshing' });
    expect(releaseGrant(undefined, 0)).toEqual({ kind: 'rejected', reason: 'missing' });
  });
});

describe('endGrant', () => {
  it.each(['upstream_rejected', 'upstream_unknown', 'unusable', 'revoked'] as const)(
    'deletes on %s',
    (reason) => {
      expect(endGrant(activeGrant(), reason)).toEqual({ kind: 'delete', reason });
      expect(endGrant(refreshingGrant(T0), reason)).toEqual({ kind: 'delete', reason });
    },
  );

  it('reports a missing grant rather than creating one', () => {
    expect(endGrant(undefined, 'revoked')).toEqual({ kind: 'rejected', reason: 'missing' });
  });
});

describe('constant-size lifecycle', () => {
  it('keeps one grant record across many claim and commit cycles', () => {
    let grant: RefreshGrant | undefined = activeGrant();
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      const nowMs = T0 + i * 1000;
      const claim = claimGrant(grant, request({ generation: i, nowMs }));
      if (claim.kind !== 'claimed') throw new Error(`claim ${i} failed: ${claim.kind}`);
      const commit = commitGrant(claim.grant, i, {
        encryptedRefreshToken: `enc-${i + 1}`,
        nowMs,
        idleTimeoutMs: IDLE_MS,
      });
      if (commit.kind !== 'committed') throw new Error(`commit ${i} failed: ${commit.kind}`);
      grant = commit.grant;
      ids.add(grant.id);
      for (const key of Object.keys(grant)) keys.add(key);
    }
    expect(ids.size).toBe(1);
    expect(grant?.generation).toBe(1000);
    expect(keys).toEqual(
      new Set([
        'id',
        'generation',
        'clientId',
        'clientKind',
        'resource',
        'encryptedRefreshToken',
        'expiresAtMs',
        'idleExpiresAtMs',
        'state',
      ]),
    );
  });

  it('does not let a stale worker resurrect a deleted grant', () => {
    const grant = refreshingGrant(T0);
    const ended = endGrant(grant, 'revoked');
    expect(ended.kind).toBe('delete');
    // The stale worker only has its old copy. Committing against no record is rejected.
    expect(
      commitGrant(undefined, 0, { encryptedRefreshToken: 'x', nowMs: T0, idleTimeoutMs: 1 }),
    ).toEqual({
      kind: 'rejected',
      reason: 'missing',
    });
  });
});
