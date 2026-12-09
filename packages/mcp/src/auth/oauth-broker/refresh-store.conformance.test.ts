import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { InMemoryRefreshStore, RefreshStoreError } from './refresh-store.js';
import { createFirestoreRefreshStore } from './stores/firestore.js';
import { createPostgresRefreshStore } from './stores/postgres.js';
import { createRedisRefreshStore } from './stores/redis.js';

import type { RefreshGrant } from './refresh-grant-state.js';
import type { GrantStep, RefreshStore } from './refresh-store.js';
import type { RefreshDocTransaction, RefreshDocumentStore } from './stores/firestore.js';
import type { SqlDatabase, SqlQueryable } from './stores/postgres.js';
import type { RedisCommandClient, RedisMulti } from './stores/redis.js';

const DAY_MS = 86_400_000;
const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

/** A grant that is alive now. Tests that need an ended grant set the expiry explicitly. */
function grant(id: string, overrides: Partial<RefreshGrant> = {}): RefreshGrant {
  const expiresAtMs = Date.now() + 30 * DAY_MS;
  return {
    id,
    generation: 0,
    clientId: 'client',
    clientKind: 'dynamic',
    resource: RESOURCE,
    encryptedRefreshToken: 'cipher',
    expiresAtMs,
    idleExpiresAtMs: expiresAtMs,
    state: { status: 'active' },
    ...overrides,
  };
}

/** Reads a grant without changing it. */
async function readGrant(store: RefreshStore, id: string): Promise<RefreshGrant | undefined> {
  return store.transact(id, (current) => ({ update: { kind: 'keep' }, result: current }));
}

/** Claims an active grant at its current generation, or reports that it is busy or missing. */
const claimIfActive: GrantStep<'busy' | 'claimed' | 'missing'> = (current) => {
  if (current === undefined) return { update: { kind: 'keep' }, result: 'missing' };
  if (current.state.status === 'refreshing') return { update: { kind: 'keep' }, result: 'busy' };
  return {
    update: {
      kind: 'put',
      grant: { ...current, state: { status: 'refreshing', startedAtMs: Date.now() } },
    },
    result: 'claimed',
  };
};

function exerciseRefreshStore(openStore: () => Promise<RefreshStore>): void {
  it('returns an inserted grant to transact unchanged', async () => {
    const store = await openStore();
    const inserted = grant('grant-read');
    await store.insert(inserted);
    expect(await readGrant(store, 'grant-read')).toEqual(inserted);
  });

  it('rejects a second insert of the same grant id', async () => {
    const store = await openStore();
    await store.insert(grant('grant-dup'));
    await expect(store.insert(grant('grant-dup'))).rejects.toBeInstanceOf(RefreshStoreError);
  });

  it('reports a missing grant as undefined', async () => {
    const store = await openStore();
    expect(await readGrant(store, 'grant-missing')).toBeUndefined();
  });

  it('writes a put back as the whole grant, including the refreshing lease', async () => {
    const store = await openStore();
    await store.insert(grant('grant-put'));
    const refreshing = grant('grant-put', {
      generation: 1,
      encryptedRefreshToken: 'next-cipher',
      state: { status: 'refreshing', startedAtMs: 1_700_000_000_000 },
    });
    await store.transact('grant-put', () => ({
      update: { kind: 'put', grant: refreshing },
      result: undefined,
    }));
    expect(await readGrant(store, 'grant-put')).toEqual(refreshing);
  });

  it('removes a grant on delete', async () => {
    const store = await openStore();
    await store.insert(grant('grant-delete'));
    await store.transact('grant-delete', () => ({ update: { kind: 'delete' }, result: undefined }));
    expect(await readGrant(store, 'grant-delete')).toBeUndefined();
  });

  it('never creates an absent grant from a put', async () => {
    const store = await openStore();
    await store.transact('grant-absent', () => ({
      update: { kind: 'put', grant: grant('grant-absent', { generation: 1 }) },
      result: undefined,
    }));
    expect(await readGrant(store, 'grant-absent')).toBeUndefined();
  });

  it('lets only one of two concurrent claims succeed', async () => {
    const store = await openStore();
    await store.insert(grant('grant-race'));
    const results = await Promise.all([
      store.transact('grant-race', claimIfActive),
      store.transact('grant-race', claimIfActive),
    ]);
    expect(results.filter((result) => result === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result === 'busy')).toHaveLength(1);
  });
}

describe('in-memory refresh store', () => {
  exerciseRefreshStore(async () => new InMemoryRefreshStore());
});

function createPgliteDatabase(db: PGlite): SqlDatabase {
  const queryable = (target: { query: PGlite['query'] }): SqlQueryable => ({
    query: async (text, params) => {
      const result = await target.query(text, params as never[]);
      return { rows: result.rows as never[] };
    },
  });
  return {
    ...queryable(db),
    transaction: (fn) => db.transaction((tx) => fn(queryable(tx))),
  };
}

describe('postgres refresh store', () => {
  let db: PGlite;
  let sql: SqlDatabase;

  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
    sql = createPgliteDatabase(db);
  }, 30_000);

  afterAll(async () => {
    await db.close();
  });

  exerciseRefreshStore(() => createPostgresRefreshStore(sql));

  it('sweeps expired grants on insert, bounded', async () => {
    const store = await createPostgresRefreshStore(sql);
    await store.insert(grant('grant-swept', { expiresAtMs: Date.now() - 1 }));
    await store.insert(grant('grant-fresh'));
    expect(await readGrant(store, 'grant-swept')).toBeUndefined();
    expect(await readGrant(store, 'grant-fresh')).toBeDefined();
  });

  it('stores the effective expiry as the earlier of the absolute and idle limits', async () => {
    const store = await createPostgresRefreshStore(sql);
    const earlyIdle = grant('grant-idle', {
      expiresAtMs: Date.now() + 10 * DAY_MS,
      idleExpiresAtMs: Date.now() + DAY_MS,
    });
    await store.insert(earlyIdle);
    const row = await sql.query<{ effective_expires_at_ms: string }>(
      'SELECT effective_expires_at_ms FROM lightdash_tools_oauth_grant WHERE grant_id = $1',
      ['grant-idle'],
    );
    expect(Number(row.rows[0]?.effective_expires_at_ms)).toBe(earlyIdle.idleExpiresAtMs);
  });
});

type MemoryRedis = RedisCommandClient & {
  /** The next `count` EXEC calls fail as if another client wrote between WATCH and EXEC. */
  conflictNextExec(count: number): void;
};

function createMemoryRedis(): MemoryRedis {
  const strings = new Map<string, string>();
  const generation = new Map<string, number>();
  let watched = new Map<string, number>();
  let conflicts = 0;

  function bump(key: string): void {
    generation.set(key, (generation.get(key) ?? 0) + 1);
  }

  return {
    conflictNextExec(count) {
      conflicts = count;
    },
    async watch(...keys) {
      for (const key of keys) watched.set(key, generation.get(key) ?? 0);
    },
    async unwatch() {
      watched = new Map();
    },
    async get(key) {
      return strings.get(key) ?? null;
    },
    multi() {
      const ops: Array<() => void> = [];
      const api: RedisMulti = {
        set(key, value) {
          ops.push(() => {
            strings.set(key, value);
            bump(key);
          });
          return api;
        },
        del(key) {
          ops.push(() => {
            strings.delete(key);
            bump(key);
          });
          return api;
        },
        async exec() {
          // Simulates another client writing between WATCH and EXEC.
          if (conflicts > 0) {
            conflicts -= 1;
            watched = new Map();
            return null;
          }
          for (const [key, seen] of watched) {
            if ((generation.get(key) ?? 0) !== seen) {
              watched = new Map();
              return null;
            }
          }
          for (const op of ops) op();
          watched = new Map();
          return ops.map(() => [null, 'OK'] as [Error | null, unknown]);
        },
      };
      return api;
    },
  };
}

describe('redis refresh store', () => {
  exerciseRefreshStore(async () => createRedisRefreshStore(createMemoryRedis()));

  it('retries a transaction whose EXEC was overtaken by another write', async () => {
    const client = createMemoryRedis();
    const store = createRedisRefreshStore(client);
    await store.insert(grant('grant-conflict'));
    client.conflictNextExec(1);
    const result = await store.transact('grant-conflict', claimIfActive);
    expect(result).toBe('claimed');
  });

  it('throws RefreshStoreError when a Redis MULTI command fails inside EXEC', async () => {
    const base = createMemoryRedis();
    const failing: RedisCommandClient = {
      ...base,
      multi() {
        const api: RedisMulti = {
          set() {
            return api;
          },
          del() {
            return api;
          },
          async exec() {
            return [[new Error('OOM command not allowed'), null]];
          },
        };
        return api;
      },
    };
    const store = createRedisRefreshStore(failing);
    await expect(store.insert(grant('grant-oom'))).rejects.toBeInstanceOf(RefreshStoreError);
  });
});

function createSerialDocumentStore(): RefreshDocumentStore {
  const docs = new Map<string, RefreshGrantDocument>();
  let chain: Promise<void> = Promise.resolve();

  return {
    async runTransaction(fn) {
      const run = chain.then(() =>
        fn({
          async get(id) {
            const doc = docs.get(id);
            return doc ? structuredClone(doc) : undefined;
          },
          async set(id, doc) {
            docs.set(id, structuredClone(doc));
          },
          async delete(id) {
            docs.delete(id);
          },
        } satisfies RefreshDocTransaction),
      );
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async deleteExpired(beforeMs) {
      for (const [id, doc] of docs) {
        if (doc.effectiveExpiresAtMs < beforeMs) docs.delete(id);
      }
    },
  };
}

type RefreshGrantDocument = Parameters<RefreshDocTransaction['set']>[1];

describe('firestore refresh store', () => {
  exerciseRefreshStore(async () => createFirestoreRefreshStore(createSerialDocumentStore()));

  it('sweeps expired grants on insert', async () => {
    const store = createFirestoreRefreshStore(createSerialDocumentStore());
    await store.insert(grant('grant-swept', { expiresAtMs: Date.now() - 1 }));
    await store.insert(grant('grant-fresh'));
    expect(await readGrant(store, 'grant-swept')).toBeUndefined();
    expect(await readGrant(store, 'grant-fresh')).toBeDefined();
  });
});
