/**
 * Server-side store for refresh grants (one row per authorization grant).
 *
 * The store is a row store with one atomic primitive: `transact` reads one grant,
 * runs a pure decision from refresh-grant-state.ts, and writes the result back in
 * the same atomic unit. Lifecycle rules live in the pure functions, not in the
 * backends, so every backend shares one set of rules.
 */
import { effectiveExpiresAtMs } from './refresh-grant-state.js';

import type { OAuthClientKind, RefreshGrant } from './refresh-grant-state.js';

export class RefreshStoreError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'RefreshStoreError';
    this.cause = options?.cause;
  }
}

/** What a decision wants the store to do with the grant it read. */
export type GrantUpdate =
  { kind: 'delete' } | { kind: 'keep' } | { kind: 'put'; grant: RefreshGrant };

/** A pure decision over the current grant. It must not perform I/O. */
export type GrantStep<T> = (current: RefreshGrant | undefined) => {
  update: GrantUpdate;
  result: T;
};

export interface RefreshStore {
  /** Creates a grant. Fails with `RefreshStoreError` when the id already exists. */
  insert(grant: RefreshGrant): Promise<void>;
  /**
   * Reads one grant, applies the step, and writes its update as one atomic unit.
   * A `put` or `delete` never creates a grant that is absent.
   */
  transact<T>(grantId: string, step: GrantStep<T>): Promise<T>;
  close?(): Promise<void>;
}

/** Attaches a backend `close` without repeating the store methods. */
export function withClose(store: RefreshStore, close: () => Promise<void>): RefreshStore {
  return {
    insert: (grant) => store.insert(grant),
    transact: <T>(grantId: string, step: GrantStep<T>) => store.transact(grantId, step),
    close,
  };
}

/** Wraps a backend failure. An existing `RefreshStoreError` is rethrown as-is. */
export async function wrapStoreError<T>(message: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RefreshStoreError) throw error;
    throw new RefreshStoreError(message, { cause: error });
  }
}

/** Store cleanup after the OAuth result is already decided. Other errors propagate. */
export async function ignoreRefreshStoreError(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (error instanceof RefreshStoreError) return;
    throw error;
  }
}

/** Absolute end of a refresh session, fixed when the grant is issued. */
export function sessionEndMs(issuedAtMs: number, maxSessionSeconds: number): number {
  return issuedAtMs + maxSessionSeconds * 1000;
}

export function storeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return 'unknown';
}

/**
 * Persisted row shape shared by the backends. The grant id is the storage key.
 * `effectiveExpiresAtMs` is derived at write time so backends can sweep on it.
 */
export interface StoredGrant {
  generation: number;
  clientId: string;
  clientKind: OAuthClientKind;
  resource: string;
  encryptedRefreshToken: string;
  expiresAtMs: number;
  idleExpiresAtMs: number;
  effectiveExpiresAtMs: number;
  /** Null when active; the lease start when a refresh is in flight. */
  refreshingSinceMs: number | null;
}

export function toStoredGrant(grant: RefreshGrant): StoredGrant {
  return {
    generation: grant.generation,
    clientId: grant.clientId,
    clientKind: grant.clientKind,
    resource: grant.resource,
    encryptedRefreshToken: grant.encryptedRefreshToken,
    expiresAtMs: grant.expiresAtMs,
    idleExpiresAtMs: grant.idleExpiresAtMs,
    effectiveExpiresAtMs: effectiveExpiresAtMs(grant),
    refreshingSinceMs: grant.state.status === 'refreshing' ? grant.state.startedAtMs : null,
  };
}

export function fromStoredGrant(id: string, stored: StoredGrant): RefreshGrant {
  return {
    id,
    generation: stored.generation,
    clientId: stored.clientId,
    clientKind: stored.clientKind,
    resource: stored.resource,
    encryptedRefreshToken: stored.encryptedRefreshToken,
    expiresAtMs: stored.expiresAtMs,
    idleExpiresAtMs: stored.idleExpiresAtMs,
    state:
      stored.refreshingSinceMs === null
        ? { status: 'active' }
        : { status: 'refreshing', startedAtMs: stored.refreshingSinceMs },
  };
}

/** Validates a decoded row. Anything else is a corrupt or foreign row. */
export function parseStoredGrant(value: unknown): StoredGrant {
  if (!isStoredGrant(value)) {
    throw new RefreshStoreError('Invalid stored refresh grant');
  }
  return value;
}

function isStoredGrant(value: unknown): value is StoredGrant {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return hasValidText(row) && hasValidTimes(row);
}

function hasValidText(row: Record<string, unknown>): boolean {
  return (
    typeof row.clientId === 'string' &&
    (row.clientKind === 'dynamic' || row.clientKind === 'managed') &&
    typeof row.resource === 'string' &&
    typeof row.encryptedRefreshToken === 'string'
  );
}

function hasValidTimes(row: Record<string, unknown>): boolean {
  return (
    isSafeInteger(row.generation) &&
    isSafeInteger(row.expiresAtMs) &&
    isSafeInteger(row.idleExpiresAtMs) &&
    isSafeInteger(row.effectiveExpiresAtMs) &&
    (row.refreshingSinceMs === null || isSafeInteger(row.refreshingSinceMs))
  );
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/** Process-local store used by tests and as the conformance reference. */
export class InMemoryRefreshStore implements RefreshStore {
  private readonly grants = new Map<string, RefreshGrant>();
  private chain: Promise<void> = Promise.resolve();

  async insert(grant: RefreshGrant): Promise<void> {
    await this.exclusive(() => {
      if (this.grants.has(grant.id)) {
        throw new RefreshStoreError('Refresh grant already exists');
      }
      this.grants.set(grant.id, cloneGrant(grant));
    });
  }

  async transact<T>(grantId: string, step: GrantStep<T>): Promise<T> {
    return this.exclusive(() => {
      const current = this.grants.get(grantId);
      const { update, result } = step(current === undefined ? undefined : cloneGrant(current));
      if (current !== undefined) {
        if (update.kind === 'put') this.grants.set(grantId, cloneGrant(update.grant));
        if (update.kind === 'delete') this.grants.delete(grantId);
      }
      return result;
    });
  }

  private async exclusive<T>(fn: () => T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

function cloneGrant(grant: RefreshGrant): RefreshGrant {
  return { ...grant, state: { ...grant.state } };
}
