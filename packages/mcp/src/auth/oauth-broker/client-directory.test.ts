import { randomBytes } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CLIENT_DIRECTORY_TTL_MS,
  createEncryptedClientDirectory,
  InMemoryClientKv,
} from './client-directory.js';
import { InMemoryOAuthBrokerStore } from './pending-store.js';
import {
  createFirestoreClientKv,
  createPostgresClientKv,
  createRedisClientKv,
  OAUTH_CLIENT_REDIS_PREFIX,
  oauthClientFirestoreCollection,
} from './stores/client-kv.js';

import type { ClientKv, StoredClient } from './client-directory.js';
import type { ClientRedis } from './stores/client-kv.js';
import type { SqlQueryable } from './stores/postgres.js';

const KEY = randomBytes(32);

function sample(): StoredClient {
  return {
    clientId: 'client-1',
    redirectUris: ['https://app.example/other', 'https://app.example/cb'],
    createdAt: 1_700_000_000_000,
  };
}

async function roundTrip(kv: ClientKv): Promise<void> {
  const directory = createEncryptedClientDirectory(kv, { key: KEY, now: () => sample().createdAt });
  const client = sample();
  await directory.put(client);
  const loaded = await directory.get(client.clientId);
  expect(loaded?.clientId).toBe(client.clientId);
  expect(loaded?.redirectUris).toEqual([...client.redirectUris].sort());
  expect(loaded?.createdAt).toBe(client.createdAt);
}

describe('sealed client directory', () => {
  it('drops a client older than 24 hours and deletes the row', async () => {
    let now = 1_000;
    const kv = new InMemoryClientKv();
    const directory = createEncryptedClientDirectory(kv, { key: KEY, now: () => now });
    await directory.put({
      clientId: 'old',
      redirectUris: ['https://app.example/cb'],
      createdAt: now,
    });
    now += CLIENT_DIRECTORY_TTL_MS + 1;
    expect(await directory.get('old')).toBeUndefined();
    expect(kv.rows.size).toBe(0);
  });

  it('writes registrations only, not pending authorizations or codes', async () => {
    const puts: string[] = [];
    const store = new InMemoryOAuthBrokerStore({
      clientDirectory: {
        async put(client) {
          puts.push(client.clientId);
        },
        async get() {
          return undefined;
        },
        async delete() {
          return undefined;
        },
      },
    });
    const client = await store.registerClient(['https://app.example/cb']);
    const pending = await store.createPending({
      clientId: client!.clientId,
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      resource: 'https://mcp.example/mcp',
      browserBindingDigest: 'digest',
      upstreamCodeVerifier: 'upstream-verifier',
    });
    await store.issueCode(pending!, { accessToken: 'access' });
    expect(puts).toEqual([client!.clientId]);
  });
});

describe('redis client directory', () => {
  it('round-trips a client under the client key prefix with an expiry', async () => {
    const strings = new Map<string, string>();
    const ttls = new Map<string, number>();
    await roundTrip(createRedisClientKv(memoryRedis(strings, ttls)));
    const keys = [...strings.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]?.startsWith(OAUTH_CLIENT_REDIS_PREFIX)).toBe(true);
    expect(keys[0]?.includes('oauth-refresh')).toBe(false);
    expect(ttls.get(keys[0]!)).toBe(CLIENT_DIRECTORY_TTL_MS / 1000);
  });
});

describe('postgres client directory', () => {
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

  it('round-trips a client in its own table', async () => {
    await roundTrip(await createPostgresClientKv(sql));
    const tables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'lightdash_tools_oauth%'`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(['lightdash_tools_oauth_client']);
  });
});

describe('firestore client directory', () => {
  it('keeps clients in a sibling collection', () => {
    expect(oauthClientFirestoreCollection('oauth_refresh')).toBe('oauth_refresh_clients');
  });

  it('round-trips a client document', async () => {
    const docs = new Map<string, { body: string; expiresAtMs: number }>();
    await roundTrip(
      createFirestoreClientKv({
        async get(id) {
          return docs.get(id);
        },
        async set(id, doc) {
          docs.set(id, doc);
        },
        async delete(id) {
          docs.delete(id);
        },
      }),
    );
    expect(docs.size).toBe(1);
  });
});

function memoryRedis(strings: Map<string, string>, ttls: Map<string, number>): ClientRedis {
  return {
    get: async (key) => strings.get(key) ?? null,
    set: async (key, value, expirySeconds) => {
      strings.set(key, value);
      ttls.set(key, expirySeconds);
    },
    del: async (key) => {
      strings.delete(key);
      ttls.delete(key);
    },
  };
}
