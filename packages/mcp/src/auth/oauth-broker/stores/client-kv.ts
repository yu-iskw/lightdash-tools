import { Firestore } from '@google-cloud/firestore';
import Redis from 'ioredis';
import { Pool } from 'pg';

import { storeErrorCode } from '../refresh-store.js';

import type { OAuthRefreshConfig } from '../../../config/load-mcp-config.js';
import type { ClientKv } from '../client-directory.js';
import type { SqlQueryable } from './postgres.js';

/** The subset of ioredis this directory uses. `set` must apply `EX`. */
export interface ClientRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expirySeconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

/** Distinct from `lightdash-tools:oauth-refresh:`. */
export const OAUTH_CLIENT_REDIS_PREFIX = 'lightdash-tools:oauth-client:';

/** Distinct from `lightdash_tools_oauth_refresh`. */
export const OAUTH_CLIENT_POSTGRES_TABLE = 'lightdash_tools_oauth_client';

/** Sibling of the refresh collection so client documents never share it. */
export function oauthClientFirestoreCollection(refreshCollection: string): string {
  return `${refreshCollection}_clients`;
}

export function createRedisClientKv(client: ClientRedis): ClientKv {
  return {
    async put(id, body, ttlSeconds) {
      await client.set(OAUTH_CLIENT_REDIS_PREFIX + id, body, ttlSeconds);
    },
    async get(id) {
      const value = await client.get(OAUTH_CLIENT_REDIS_PREFIX + id);
      return value ?? undefined;
    },
    async delete(id) {
      await client.del(OAUTH_CLIENT_REDIS_PREFIX + id);
    },
  };
}

export async function createPostgresClientKv(db: SqlQueryable): Promise<ClientKv> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${OAUTH_CLIENT_POSTGRES_TABLE} (
      client_digest text PRIMARY KEY,
      body text NOT NULL,
      expires_at timestamptz NOT NULL
    )`,
  );
  return {
    async put(id, body, ttlSeconds) {
      const expiresAtMs = Date.now() + ttlSeconds * 1000;
      await db.query(
        `INSERT INTO ${OAUTH_CLIENT_POSTGRES_TABLE} (client_digest, body, expires_at)
         VALUES ($1, $2, to_timestamp($3::double precision / 1000))
         ON CONFLICT (client_digest) DO UPDATE
         SET body = EXCLUDED.body, expires_at = EXCLUDED.expires_at`,
        [id, body, expiresAtMs],
      );
    },
    async get(id) {
      const result = await db.query<{ body: string }>(
        `SELECT body FROM ${OAUTH_CLIENT_POSTGRES_TABLE}
         WHERE client_digest = $1 AND expires_at > now()`,
        [id],
      );
      const row = result.rows[0];
      if (row) return row.body;
      await db.query(
        `DELETE FROM ${OAUTH_CLIENT_POSTGRES_TABLE}
         WHERE client_digest = $1 AND expires_at <= now()`,
        [id],
      );
      return undefined;
    },
    async delete(id) {
      await db.query(`DELETE FROM ${OAUTH_CLIENT_POSTGRES_TABLE} WHERE client_digest = $1`, [id]);
    },
  };
}

export interface ClientDocument {
  body: string;
  expiresAtMs: number;
}

/** Subset of Firestore used by the client adapter. Tests can supply the same shape. */
export interface ClientDocumentStore {
  get(id: string): Promise<ClientDocument | undefined>;
  set(id: string, doc: ClientDocument): Promise<void>;
  delete(id: string): Promise<void>;
}

export function createFirestoreClientKv(
  store: ClientDocumentStore,
  now: () => number = Date.now,
): ClientKv {
  return {
    async put(id, body, ttlSeconds) {
      await store.set(id, { body, expiresAtMs: now() + ttlSeconds * 1000 });
    },
    async get(id) {
      const doc = await store.get(id);
      if (!doc) return undefined;
      if (doc.expiresAtMs <= now()) {
        await store.delete(id);
        return undefined;
      }
      return doc.body;
    },
    async delete(id) {
      await store.delete(id);
    },
  };
}

export async function openRedisClientKv(
  config: Extract<OAuthRefreshConfig, { kind: 'redis' }>,
): Promise<{ kv: ClientKv; close: () => Promise<void> }> {
  const client = new Redis(config.redisUrl.expose(), {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
  });
  client.on('error', (error) => {
    console.error(`Redis client directory error (${storeErrorCode(error)})`);
  });
  try {
    await client.connect();
    await client.ping();
  } catch (error) {
    client.disconnect();
    console.error(`Redis client directory connection failed (${storeErrorCode(error)})`);
    throw new Error('Redis client directory is unavailable');
  }
  return {
    kv: createRedisClientKv({
      get: (key) => client.get(key),
      set: (key, value, expirySeconds) => client.set(key, value, 'EX', expirySeconds),
      del: (key) => client.del(key),
    }),
    close: async () => {
      await client.quit();
    },
  };
}

export async function openPostgresClientKv(
  config: Extract<OAuthRefreshConfig, { kind: 'postgres' }>,
): Promise<{ kv: ClientKv; close: () => Promise<void> }> {
  const pool = new Pool({ connectionString: config.postgresUrl.expose() });
  pool.on('error', (error) => {
    console.error(`Postgres client directory pool error (${storeErrorCode(error)})`);
  });
  const db: SqlQueryable = {
    query: async <Row extends Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: Row[] }> => {
      const result = await pool.query<Row>(sql, params);
      return { rows: result.rows };
    },
  };
  try {
    const kv = await createPostgresClientKv(db);
    return { kv, close: () => pool.end() };
  } catch (error) {
    await pool.end().catch(() => undefined);
    console.error(`Postgres client directory connection failed (${storeErrorCode(error)})`);
    throw new Error('Postgres client directory is unavailable');
  }
}

export async function openFirestoreClientKv(
  config: Extract<OAuthRefreshConfig, { kind: 'firestore' }>,
): Promise<{ kv: ClientKv; close: () => Promise<void> }> {
  const db = new Firestore({ projectId: config.firestoreProjectId });
  const collectionName = oauthClientFirestoreCollection(config.firestoreCollection);
  try {
    await db.collection(collectionName).limit(1).get();
  } catch (error) {
    await db.terminate().catch(() => undefined);
    const name = error instanceof Error ? error.name : 'Error';
    console.error(`Firestore client directory connection failed (${name})`);
    throw new Error('Firestore client directory is unavailable');
  }
  const collection = db.collection(collectionName);
  const kv = createFirestoreClientKv({
    async get(id) {
      const snap = await collection.doc(id).get();
      if (!snap.exists) return undefined;
      const parsed = parseClientDocument(snap.data());
      if (!parsed) {
        await collection.doc(id).delete();
        return undefined;
      }
      return parsed;
    },
    async set(id, doc) {
      await collection.doc(id).set(doc);
    },
    async delete(id) {
      await collection.doc(id).delete();
    },
  });
  return { kv, close: () => db.terminate() };
}

function parseClientDocument(value: unknown): ClientDocument | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const doc = value as Record<string, unknown>;
  if (typeof doc.body !== 'string' || typeof doc.expiresAtMs !== 'number') return undefined;
  if (!Number.isSafeInteger(doc.expiresAtMs)) return undefined;
  return { body: doc.body, expiresAtMs: doc.expiresAtMs };
}
