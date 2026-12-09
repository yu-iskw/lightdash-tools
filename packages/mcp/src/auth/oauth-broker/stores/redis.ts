import Redis from 'ioredis';

import { effectiveExpiresAtMs } from '../refresh-grant-state.js';
import {
  fromStoredGrant,
  parseStoredGrant,
  RefreshStoreError,
  storeErrorCode,
  toStoredGrant,
  withClose,
  wrapStoreError,
} from '../refresh-store.js';

import type { OAuthRefreshConfig } from '../../../config/load-mcp-config.js';
import type { RefreshGrant } from '../refresh-grant-state.js';
import type { GrantStep, GrantUpdate, RefreshStore } from '../refresh-store.js';

const KEY_PREFIX = 'lightdash-tools:oauth-grant:';
const MAX_ATTEMPTS = 8;

export type RedisExecResult = Array<[Error | null, unknown]> | null;

export interface RedisMulti {
  /** Writes the value and expires it after `expirySeconds`, so Redis drops the grant itself. */
  set(key: string, value: string, expirySeconds: number): RedisMulti;
  del(key: string): RedisMulti;
  exec(): Promise<RedisExecResult>;
}

/** Subset of ioredis used by the grant adapter. Tests can supply the same shape. */
export interface RedisCommandClient {
  watch(...keys: string[]): Promise<unknown>;
  unwatch(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  multi(): RedisMulti;
}

export function createRedisRefreshStore(client: RedisCommandClient): RefreshStore {
  return new RedisRefreshStore(client);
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
  const store = createRedisRefreshStore(asRedisCommandClient(client));
  return withClose(store, async () => {
    await client.quit();
  });
}

class RedisRefreshStore implements RefreshStore {
  private chain: Promise<void> = Promise.resolve();
  private dirtyWatch = false;

  constructor(private readonly client: RedisCommandClient) {}

  async insert(grant: RefreshGrant): Promise<void> {
    await this.serialized(async () => {
      const key = grantKey(grant.id);
      const ttl = ttlSeconds(effectiveExpiresAtMs(grant));
      if (ttl <= 0) throw new RefreshStoreError('Refresh session has ended');
      await this.watch(key);
      if ((await this.client.get(key)) !== null) {
        await this.unwatch();
        throw new RefreshStoreError('Refresh grant already exists');
      }
      const applied = await this.commit(
        this.client.multi().set(key, JSON.stringify(toStoredGrant(grant)), ttl),
      );
      if (applied === null) throw new RefreshStoreError('Redis refresh insert was not applied');
    });
  }

  /**
   * WATCH the grant key, read, decide, and write with MULTI/EXEC. A concurrent change
   * makes EXEC return null, and the whole decision is retried against the new state.
   */
  async transact<T>(grantId: string, step: GrantStep<T>): Promise<T> {
    return this.serialized(async () => {
      const key = grantKey(grantId);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        await this.watch(key);
        const raw = await this.client.get(key);
        const current = raw === null ? undefined : fromStoredGrant(grantId, parseGrant(raw));
        const { update, result } = step(current);
        const multi = this.writeFor(key, update, current);
        if (multi === undefined) {
          await this.unwatch();
          return result;
        }
        if ((await this.commit(multi)) !== null) return result;
      }
      throw new RefreshStoreError('Redis refresh grant update conflicted');
    });
  }

  /** Builds the write for an update. Undefined means nothing to write. */
  private writeFor(
    key: string,
    update: GrantUpdate,
    current: RefreshGrant | undefined,
  ): RedisMulti | undefined {
    // A put or delete never creates a grant that is absent.
    if (update.kind === 'keep' || current === undefined) return undefined;
    if (update.kind === 'delete') return this.client.multi().del(key);
    const ttl = ttlSeconds(effectiveExpiresAtMs(update.grant));
    if (ttl <= 0) return this.client.multi().del(key);
    return this.client.multi().set(key, JSON.stringify(toStoredGrant(update.grant)), ttl);
  }

  /**
   * One Redis connection cannot interleave two WATCH/MULTI transactions.
   * Serialize them in-process. Other replicas still rely on WATCH.
   */
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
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

  private async watch(key: string): Promise<void> {
    this.dirtyWatch = true;
    await this.client.watch(key);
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
    multi() {
      const pending = client.multi();
      const wrapped: RedisMulti = {
        set(key, value, expirySeconds) {
          pending.set(key, value, 'EX', expirySeconds);
          return wrapped;
        },
        del(key) {
          pending.del(key);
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

function grantKey(grantId: string): string {
  return `${KEY_PREFIX}${grantId}`;
}

/** Seconds until the effective expiry. Zero or less means the grant has already ended. */
function ttlSeconds(effectiveAtMs: number): number {
  const remainingMs = effectiveAtMs - Date.now();
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / 1000);
}

function parseGrant(raw: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new RefreshStoreError('Invalid Redis refresh grant', { cause: error });
  }
  return parseStoredGrant(parsed);
}
