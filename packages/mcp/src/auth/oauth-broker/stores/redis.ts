import Redis from 'ioredis';

import {
  RefreshStoreError,
  sessionEndMs,
  storeErrorCode,
  withClose,
  wrapStoreError,
} from '../refresh-store.js';

import type { OAuthRefreshConfig } from '../../../config/load-mcp-config.js';
import type {
  ConsumeResult,
  OAuthClientKind,
  RefreshStore,
  RefreshStoreRecord,
} from '../refresh-store.js';

const DATA_PREFIX = 'lightdash-tools:oauth-refresh:';
const FAMILY_PREFIX = 'lightdash-tools:oauth-refresh-family:';
const REVOKED_PREFIX = 'lightdash-tools:oauth-refresh-revoked:';
const MAX_ATTEMPTS = 8;

interface RedisPayload {
  familyId: string;
  firstIssuedAtMs: number;
  clientId: string;
  clientKind: OAuthClientKind;
  resource: string;
  encryptedRefreshToken: string;
  consumed: boolean;
}

interface RedisUpdateDecision {
  write: boolean;
  drop?: boolean;
  payload: RedisPayload;
}

type RedisDecide = (payload: RedisPayload, related: string | null) => RedisUpdateDecision;

export type RedisExecResult = Array<[Error | null, unknown]> | null;

export interface RedisMulti {
  set(key: string, value: string, expirySeconds?: number): RedisMulti;
  sadd(key: string, member: string): RedisMulti;
  srem(key: string, member: string): RedisMulti;
  expire(key: string, seconds: number): RedisMulti;
  del(...keys: string[]): RedisMulti;
  exec(): Promise<RedisExecResult>;
}

/** Subset of ioredis used by the refresh adapter. Tests can supply the same shape. */
export interface RedisCommandClient {
  watch(...keys: string[]): Promise<unknown>;
  unwatch(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  smembers(key: string): Promise<string[]>;
  multi(): RedisMulti;
}

export function createRedisRefreshStore(
  client: RedisCommandClient,
  options: { maxSessionSeconds: number },
): RefreshStore {
  return new RedisRefreshStore(client, options.maxSessionSeconds);
}

export async function openRedisRefreshStore(
  config: Extract<OAuthRefreshConfig, { kind: 'redis' }>,
): Promise<RefreshStore> {
  const client = new Redis(config.redisUrl.expose(), {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
  });
  client.on('error', (error) => {
    console.error(`Redis refresh client error (${storeErrorCode(error)})`);
  });
  try {
    await client.connect();
    await client.ping();
  } catch (error) {
    client.disconnect();
    console.error(`Redis refresh store connection failed (${storeErrorCode(error)})`);
    throw new Error('Redis refresh store is unavailable');
  }
  const store = createRedisRefreshStore(asRedisCommandClient(client), {
    maxSessionSeconds: config.maxSessionSeconds,
  });
  return withClose(store, async () => {
    await client.quit();
  });
}

class RedisRefreshStore implements RefreshStore {
  private chain: Promise<void> = Promise.resolve();
  private dirtyWatch = false;

  constructor(
    private readonly client: RedisCommandClient,
    private readonly maxSessionSeconds: number,
  ) {}

  async put(handleDigest: string, record: RefreshStoreRecord): Promise<void> {
    const key = dataKey(handleDigest);
    const familyKey = familySetKey(record.familyId);
    const revokedKey = revokedDataKey(record.familyId);
    const ttl = this.ttlSeconds(record.firstIssuedAtMs);
    if (ttl <= 0) {
      throw new RefreshStoreError('Refresh session has ended');
    }
    await this.failAsStore(async () => {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        await this.watch(revokedKey);
        const revoked = await this.client.get(revokedKey);
        if (revoked !== null) {
          await this.unwatch();
          throw new RefreshStoreError('Refresh family is revoked');
        }
        const multi = this.client.multi();
        multi.set(key, JSON.stringify(toPayload(record, false)), ttl);
        multi.sadd(familyKey, handleDigest);
        multi.expire(familyKey, ttl);
        const result = await this.commit(multi);
        if (result !== null) return;
      }
      throw new RefreshStoreError('Redis refresh put was not applied');
    });
  }

  async consume(handleDigest: string): Promise<ConsumeResult> {
    const key = dataKey(handleDigest);
    return this.failAsStore(async () => {
      const updated = await this.compareAndSet(
        key,
        (payload, revoked) => {
          if (revoked !== null) return { write: false, drop: true, payload };
          if (payload.consumed) return { write: false, payload };
          return { write: true, payload: { ...payload, consumed: true } };
        },
        (payload) => revokedDataKey(payload.familyId),
      );
      if (updated === 'missing') return { status: 'missing' };
      if (!updated.wrote) {
        if (updated.drop) await this.commit(this.client.multi().del(key));
        return { status: 'reused', record: toRecord(updated.payload) };
      }
      return { status: 'ok', record: toRecord(updated.payload) };
    });
  }

  async release(handleDigest: string): Promise<void> {
    const key = dataKey(handleDigest);
    await this.failAsStore(async () => {
      await this.compareAndSet(key, (payload) => ({
        write: true,
        payload: { ...payload, consumed: false },
      }));
    });
  }

  async revokeFamily(familyId: string): Promise<void> {
    const familyKey = familySetKey(familyId);
    await this.failAsStore(async () => {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        await this.watch(familyKey);
        const members = await this.client.smembers(familyKey);
        const multi = this.client.multi();
        multi.set(revokedDataKey(familyId), '1', this.maxSessionSeconds);
        if (members.length > 0) {
          multi.del(...members.map((digest) => dataKey(digest)));
        }
        multi.del(familyKey);
        const applied = await this.commit(multi);
        if (applied !== null) return;
      }
      throw new RefreshStoreError('Redis refresh revoke was not applied');
    });
  }

  async delete(handleDigest: string): Promise<void> {
    const key = dataKey(handleDigest);
    await this.failAsStore(async () => {
      const raw = await this.client.get(key);
      const multi = this.client.multi();
      if (raw !== null) {
        const familyId = tryReadFamilyId(raw);
        if (familyId !== undefined) multi.srem(familySetKey(familyId), handleDigest);
      }
      multi.del(key);
      await this.commit(multi);
    });
  }

  /**
   * One Redis connection cannot interleave two WATCH/MULTI transactions.
   * Serialize them in-process. Other replicas still rely on WATCH.
   */
  private async failAsStore<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() =>
      wrapStoreError('Redis refresh store request failed', async () => {
        if (this.dirtyWatch) await this.unwatch();
        return fn();
      }),
    );
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async watch(...keys: string[]): Promise<void> {
    this.dirtyWatch = true;
    await this.client.watch(...keys);
  }

  private async unwatch(): Promise<void> {
    await this.client.unwatch();
    this.dirtyWatch = false;
  }

  private async commit(multi: RedisMulti): Promise<RedisExecResult> {
    const result = await multi.exec();
    this.dirtyWatch = false;
    if (result === null) return null;
    for (const [error] of result) {
      if (error !== null) {
        throw new RefreshStoreError('Redis refresh transaction command failed', { cause: error });
      }
    }
    return result;
  }

  private async compareAndSet(
    key: string,
    decide: RedisDecide,
    relatedKey?: (payload: RedisPayload) => string,
  ): Promise<'missing' | { payload: RedisPayload; wrote: boolean; drop?: boolean }> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const decision = await this.readForUpdate(key, decide, relatedKey);
      if (decision === 'missing') return 'missing';
      if (!decision.write) {
        return { payload: decision.payload, wrote: false, drop: decision.drop };
      }
      const stored = await this.writePayload(key, decision.payload);
      if (stored) return { payload: decision.payload, wrote: true };
    }
    throw new RefreshStoreError('Redis refresh update conflicted');
  }

  private async readForUpdate(
    key: string,
    decide: RedisDecide,
    relatedKey?: (payload: RedisPayload) => string,
  ): Promise<RedisUpdateDecision | 'missing'> {
    await this.watch(key);
    const raw = await this.client.get(key);
    if (raw === null) {
      await this.unwatch();
      return 'missing';
    }
    const payload = parsePayload(raw);
    const extra = relatedKey?.(payload);
    if (extra !== undefined) await this.watch(extra);
    const related = extra === undefined ? null : await this.client.get(extra);
    const decision = decide(payload, related);
    if (!decision.write) await this.unwatch();
    return decision;
  }

  /** Keeps a consumed payload until the grant applies the session cap. */
  private async writePayload(key: string, payload: RedisPayload): Promise<boolean> {
    const ttl = Math.max(1, this.ttlSeconds(payload.firstIssuedAtMs));
    const result = await this.commit(this.client.multi().set(key, JSON.stringify(payload), ttl));
    return result !== null;
  }

  /** Seconds until the session cap. Zero means the cap has already passed. */
  private ttlSeconds(firstIssuedAtMs: number): number {
    const remainingMs = sessionEndMs(firstIssuedAtMs, this.maxSessionSeconds) - Date.now();
    if (remainingMs <= 0) return 0;
    return Math.ceil(remainingMs / 1000);
  }
}

function asRedisCommandClient(client: Redis): RedisCommandClient {
  let connectionEpoch = 0;
  let watchedEpoch: number | undefined;
  client.on('close', () => {
    connectionEpoch += 1;
  });

  return {
    watch: (...keys) => {
      watchedEpoch = connectionEpoch;
      return client.watch(...keys);
    },
    unwatch: () => {
      watchedEpoch = undefined;
      return client.unwatch();
    },
    get: (key) => client.get(key),
    smembers: (key) => client.smembers(key),
    multi() {
      const pending = client.multi();
      const wrapped: RedisMulti = {
        set(key, value, expirySeconds) {
          if (expirySeconds === undefined) pending.set(key, value);
          else pending.set(key, value, 'EX', expirySeconds);
          return wrapped;
        },
        sadd(key, member) {
          pending.sadd(key, member);
          return wrapped;
        },
        srem(key, member) {
          pending.srem(key, member);
          return wrapped;
        },
        expire(key, seconds) {
          pending.expire(key, seconds);
          return wrapped;
        },
        del(...keys) {
          pending.del(...keys);
          return wrapped;
        },
        async exec() {
          const startedEpoch = watchedEpoch;
          watchedEpoch = undefined;
          if (startedEpoch !== undefined && startedEpoch !== connectionEpoch) {
            throw new RefreshStoreError('Redis connection reset during watched transaction');
          }
          return pending.exec();
        },
      };
      return wrapped;
    },
  };
}

function tryReadFamilyId(raw: string): string | undefined {
  try {
    return parsePayload(raw).familyId;
  } catch {
    return undefined;
  }
}

function dataKey(digest: string): string {
  return `${DATA_PREFIX}${digest}`;
}

function familySetKey(familyId: string): string {
  return `${FAMILY_PREFIX}${familyId}`;
}

function revokedDataKey(familyId: string): string {
  return `${REVOKED_PREFIX}${familyId}`;
}

function toPayload(record: RefreshStoreRecord, consumed: boolean): RedisPayload {
  return {
    familyId: record.familyId,
    firstIssuedAtMs: record.firstIssuedAtMs,
    clientId: record.clientId,
    clientKind: record.clientKind,
    resource: record.resource,
    encryptedRefreshToken: record.encryptedRefreshToken,
    consumed,
  };
}

function toRecord(payload: RedisPayload): RefreshStoreRecord {
  return {
    familyId: payload.familyId,
    firstIssuedAtMs: payload.firstIssuedAtMs,
    clientId: payload.clientId,
    clientKind: payload.clientKind,
    resource: payload.resource,
    encryptedRefreshToken: payload.encryptedRefreshToken,
  };
}

function parsePayload(raw: string): RedisPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new RefreshStoreError('Invalid Redis refresh payload', { cause: error });
  }
  if (!isPayload(parsed)) {
    throw new RefreshStoreError('Invalid Redis refresh payload');
  }
  return parsed;
}

function isPayload(value: unknown): value is RedisPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.familyId === 'string' &&
    typeof record.firstIssuedAtMs === 'number' &&
    Number.isSafeInteger(record.firstIssuedAtMs) &&
    typeof record.clientId === 'string' &&
    (record.clientKind === 'dynamic' || record.clientKind === 'managed') &&
    typeof record.resource === 'string' &&
    typeof record.encryptedRefreshToken === 'string' &&
    typeof record.consumed === 'boolean'
  );
}
