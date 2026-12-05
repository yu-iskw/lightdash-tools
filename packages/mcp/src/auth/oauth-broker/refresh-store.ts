/**
 * Server-side Lightdash refresh-token store (ADR-0037).
 *
 * `consume` is single-use. A second consume of the same handle is `reused`
 * so the broker can revoke the family. `release` undoes a consume when the
 * upstream call did not finish.
 */

export class RefreshStoreError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'RefreshStoreError';
    this.cause = options?.cause;
  }
}

/** `put` into a family that was revoked (tombstoned); never retryable. */
export class RefreshFamilyRevokedError extends RefreshStoreError {
  constructor() {
    super('Refresh family is revoked');
    this.name = 'RefreshFamilyRevokedError';
  }
}

/** Fields stored next to the encrypted upstream refresh token. */
export interface RefreshStoreRecord {
  familyId: string;
  firstIssuedAtMs: number;
  clientId: string;
  resource: string;
  scope?: string;
  encryptedRefreshToken: string;
}

export type ConsumeResult =
  | { status: 'missing' }
  | { status: 'ok'; record: RefreshStoreRecord }
  | { status: 'reused'; record: RefreshStoreRecord };

export interface RefreshStore {
  put(handleDigest: string, record: RefreshStoreRecord): Promise<void>;
  consume(handleDigest: string): Promise<ConsumeResult>;
  /** Clears a consume so the same handle can be presented again. */
  release(handleDigest: string): Promise<void>;
  revokeFamily(familyId: string): Promise<void>;
  delete(handleDigest: string): Promise<void>;
  close?(): Promise<void>;
}

/** Attaches a backend `close` without repeating the five store methods. */
export function withClose(store: RefreshStore, close: () => Promise<void>): RefreshStore {
  return {
    put: (digest, record) => store.put(digest, record),
    consume: (digest) => store.consume(digest),
    release: (digest) => store.release(digest),
    revokeFamily: (familyId) => store.revokeFamily(familyId),
    delete: (digest) => store.delete(digest),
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
export async function ignoreRefreshStoreError(work: Promise<void>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (error instanceof RefreshStoreError) return;
    throw error;
  }
}

/** Absolute end of a refresh family, shared by the grant and every store. */
export function sessionEndMs(firstIssuedAtMs: number, maxSessionSeconds: number): number {
  return firstIssuedAtMs + maxSessionSeconds * 1000;
}

export function storeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String(error.code);
  }
  return 'unknown';
}

interface MemoryRow {
  record: RefreshStoreRecord;
  consumed: boolean;
}

/** Process-local store used by tests and as the conformance reference. */
export class InMemoryRefreshStore implements RefreshStore {
  private readonly rows = new Map<string, MemoryRow>();
  private readonly revoked = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  async put(handleDigest: string, record: RefreshStoreRecord): Promise<void> {
    await this.exclusive(() => {
      if (this.revoked.has(record.familyId)) {
        throw new RefreshFamilyRevokedError();
      }
      this.rows.set(handleDigest, { record: cloneRecord(record), consumed: false });
    });
  }

  async consume(handleDigest: string): Promise<ConsumeResult> {
    return this.exclusive(() => {
      const row = this.rows.get(handleDigest);
      if (!row) return { status: 'missing' };
      if (row.consumed || this.revoked.has(row.record.familyId)) {
        return { status: 'reused', record: cloneRecord(row.record) };
      }
      row.consumed = true;
      return { status: 'ok', record: cloneRecord(row.record) };
    });
  }

  async release(handleDigest: string): Promise<void> {
    await this.exclusive(() => {
      const row = this.rows.get(handleDigest);
      if (row) row.consumed = false;
    });
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.exclusive(() => {
      this.revoked.add(familyId);
      for (const [digest, row] of this.rows) {
        if (row.record.familyId === familyId) this.rows.delete(digest);
      }
    });
  }

  async delete(handleDigest: string): Promise<void> {
    await this.exclusive(() => {
      this.rows.delete(handleDigest);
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

function cloneRecord(record: RefreshStoreRecord): RefreshStoreRecord {
  return { ...record };
}
