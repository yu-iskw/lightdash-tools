import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { InMemoryRefreshStore, RefreshStoreError } from './refresh-store.js';
import { createFirestoreRefreshStore } from './stores/firestore.js';
import { createPostgresRefreshStore } from './stores/postgres.js';
import { createRedisRefreshStore } from './stores/redis.js';

import type { RefreshStore, RefreshStoreRecord } from './refresh-store.js';
import type {
  RefreshDocument,
  RefreshDocumentStore,
  RefreshDocTransaction,
} from './stores/firestore.js';
import type { SqlQueryable } from './stores/postgres.js';
import type { RedisCommandClient, RedisMulti } from './stores/redis.js';

const LONG_SESSION_SECONDS = 3_153_600_000;

function sample(familyId: string, token = 'cipher'): RefreshStoreRecord {
  return {
    familyId,
    firstIssuedAtMs: 1_700_000_000_000,
    clientId: 'client',
    clientKind: 'dynamic',
    resource: 'https://mcp.example.com/semantic-layer/v1/mcp',
    encryptedRefreshToken: token,
  };
}

function exerciseRefreshStore(openStore: () => Promise<RefreshStore>): void {
  it('consumes a handle once and reports reuse', async () => {
    const store = await openStore();
    await store.put('digest-a', sample('family-a'));
    const first = await store.consume('digest-a');
    expect(first).toMatchObject({ status: 'ok', record: { familyId: 'family-a' } });
    const second = await store.consume('digest-a');
    expect(second).toMatchObject({ status: 'reused', record: { familyId: 'family-a' } });
  });

  it('reports a missing handle', async () => {
    const store = await openStore();
    expect(await store.consume('missing')).toEqual({ status: 'missing' });
  });

  it('lets only one of two concurrent consumes succeed', async () => {
    const store = await openStore();
    await store.put('digest-race', sample('family-race'));
    const results = await Promise.all([store.consume('digest-race'), store.consume('digest-race')]);
    const ok = results.filter((result) => result.status === 'ok');
    const reused = results.filter((result) => result.status === 'reused');
    expect(ok).toHaveLength(1);
    expect(reused).toMatchObject([{ status: 'reused', record: { familyId: 'family-race' } }]);
  });

  it('releases a consume so the same handle can be retried', async () => {
    const store = await openStore();
    await store.put('digest-release', sample('family-release'));
    expect((await store.consume('digest-release')).status).toBe('ok');
    await store.release('digest-release');
    expect((await store.consume('digest-release')).status).toBe('ok');
  });

  it('revokeFamily removes every handle in the family', async () => {
    const store = await openStore();
    await store.put('digest-1', sample('family-revoke', 'one'));
    await store.put('digest-2', sample('family-revoke', 'two'));
    await store.revokeFamily('family-revoke');
    expect(await store.consume('digest-1')).toEqual({ status: 'missing' });
    expect(await store.consume('digest-2')).toEqual({ status: 'missing' });
  });

  it('delete removes one handle', async () => {
    const store = await openStore();
    await store.put('digest-delete', sample('family-delete'));
    await store.delete('digest-delete');
    expect(await store.consume('digest-delete')).toEqual({ status: 'missing' });
  });

  it('does not store a handle after revokeFamily', async () => {
    const store = await openStore();
    await store.put('digest-old', sample('family-dead'));
    await store.revokeFamily('family-dead');
    await expect(store.put('digest-new', sample('family-dead'))).rejects.toBeInstanceOf(
      RefreshStoreError,
    );
    expect(await store.consume('digest-new')).toEqual({ status: 'missing' });
  });
}

async function expectPastCapHandle(openStore: () => Promise<RefreshStore>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  const issuedAt = Date.parse('2026-01-01T00:00:00Z');
  vi.setSystemTime(issuedAt);
  try {
    const store = await openStore();
    await store.put('digest-cap', { ...sample('family-cap'), firstIssuedAtMs: issuedAt });
    vi.setSystemTime(issuedAt + 61_000);
    await expect(store.consume('digest-cap')).resolves.toMatchObject({
      status: 'ok',
      record: { familyId: 'family-cap' },
    });
    await expect(
      store.put('digest-late', { ...sample('family-cap'), firstIssuedAtMs: issuedAt }),
    ).rejects.toBeInstanceOf(RefreshStoreError);
  } finally {
    vi.useRealTimers();
  }
}

describe('in-memory refresh store', () => {
  exerciseRefreshStore(async () => new InMemoryRefreshStore());
});

describe('postgres refresh store', () => {
  let db: PGlite;
  let sql: SqlQueryable;

  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
    sql = {
      query: async (text, params) => {
        const result = await db.query(text, params as never[]);
        return { rows: result.rows as never[] };
      },
    };
  }, 30_000);

  afterAll(async () => {
    await db.close();
  });

  exerciseRefreshStore(() =>
    createPostgresRefreshStore(sql, { maxSessionSeconds: LONG_SESSION_SECONDS }),
  );

  it('returns a handle past the session cap and refuses a later put', async () => {
    await expectPastCapHandle(() => createPostgresRefreshStore(sql, { maxSessionSeconds: 60 }));
  });
});

function createMemoryRedis(): RedisCommandClient {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const generation = new Map<string, number>();
  let watched = new Map<string, number>();

  function bump(key: string): void {
    generation.set(key, (generation.get(key) ?? 0) + 1);
  }

  return {
    async watch(...keys) {
      for (const key of keys) watched.set(key, generation.get(key) ?? 0);
    },
    async unwatch() {
      watched = new Map();
    },
    async get(key) {
      return strings.get(key) ?? null;
    },
    async smembers(key) {
      return [...(sets.get(key) ?? [])];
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
        sadd(key, member) {
          ops.push(() => {
            const members = sets.get(key) ?? new Set<string>();
            members.add(member);
            sets.set(key, members);
            bump(key);
          });
          return api;
        },
        srem(key, member) {
          ops.push(() => {
            sets.get(key)?.delete(member);
            bump(key);
          });
          return api;
        },
        expire() {
          return api;
        },
        del(...keys) {
          ops.push(() => {
            for (const key of keys) {
              strings.delete(key);
              sets.delete(key);
              bump(key);
            }
          });
          return api;
        },
        async exec() {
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
  exerciseRefreshStore(async () =>
    createRedisRefreshStore(createMemoryRedis(), { maxSessionSeconds: LONG_SESSION_SECONDS }),
  );

  it('returns a handle past the session cap and refuses a later put', async () => {
    await expectPastCapHandle(async () =>
      createRedisRefreshStore(createMemoryRedis(), { maxSessionSeconds: 60 }),
    );
  });

  it('throws RefreshStoreError when a Redis MULTI command fails inside EXEC', async () => {
    const base = createMemoryRedis();
    const failing: RedisCommandClient = {
      ...base,
      multi() {
        const inner = base.multi();
        return {
          ...inner,
          async exec() {
            return [[new Error('OOM command not allowed'), null]];
          },
        };
      },
    };
    const store = createRedisRefreshStore(failing, { maxSessionSeconds: LONG_SESSION_SECONDS });
    await expect(store.put('digest-oom', sample('family-oom'))).rejects.toBeInstanceOf(
      RefreshStoreError,
    );
  });
});

function createSerialDocumentStore(): RefreshDocumentStore {
  const docs = new Map<string, RefreshDocument>();
  let chain: Promise<void> = Promise.resolve();

  return {
    async runTransaction(fn) {
      const run = chain.then(() =>
        fn({
          async get(id) {
            const doc = docs.get(id);
            return doc ? { ...doc } : undefined;
          },
          async set(id, doc) {
            docs.set(id, { ...doc });
          },
          async delete(id) {
            docs.delete(id);
          },
          async idsByFamily(familyId) {
            return [...docs.entries()]
              .filter(([, doc]) => doc.familyId === familyId)
              .map(([id]) => id);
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
        if (doc.firstIssuedAtMs < beforeMs) docs.delete(id);
      }
    },
  };
}

describe('firestore refresh store', () => {
  exerciseRefreshStore(async () =>
    createFirestoreRefreshStore(createSerialDocumentStore(), {
      maxSessionSeconds: LONG_SESSION_SECONDS,
    }),
  );

  it('returns a handle past the session cap and refuses a later put', async () => {
    await expectPastCapHandle(async () =>
      createFirestoreRefreshStore(createSerialDocumentStore(), { maxSessionSeconds: 60 }),
    );
  });
});
