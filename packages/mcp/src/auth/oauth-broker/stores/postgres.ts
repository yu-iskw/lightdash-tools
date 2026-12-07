import { Pool } from 'pg';

import {
  fromStoredGrant,
  ignoreRefreshStoreError,
  parseStoredGrant,
  RefreshStoreError,
  storeErrorCode,
  toStoredGrant,
  withClose,
  wrapStoreError,
} from '../refresh-store.js';

import type { OAuthRefreshConfig } from '../../../config/load-mcp-config.js';
import type { RefreshGrant } from '../refresh-grant-state.js';
import type { GrantStep, RefreshStore, StoredGrant } from '../refresh-store.js';

const TABLE = 'lightdash_tools_oauth_grant';
const SWEEP_BATCH = 400;

const COLUMNS = `grant_id, generation, client_id, client_kind, resource,
  encrypted_refresh_token, expires_at_ms, idle_expires_at_ms,
  effective_expires_at_ms, refreshing_since_ms`;

export interface SqlQueryable {
  query<Row extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

/** A database that can run several statements on one connection atomically. */
export interface SqlDatabase extends SqlQueryable {
  transaction<T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T>;
}

type GrantRow = {
  generation: number | string;
  client_id: string;
  client_kind: string;
  resource: string;
  encrypted_refresh_token: string;
  expires_at_ms: number | string;
  idle_expires_at_ms: number | string;
  effective_expires_at_ms: number | string;
  refreshing_since_ms: number | string | null;
};

export async function createPostgresRefreshStore(db: SqlDatabase): Promise<RefreshStore> {
  await ensureGrantTable(db);
  return new PostgresRefreshStore(db);
}

export async function openPostgresRefreshStore(
  config: Extract<OAuthRefreshConfig, { kind: 'postgres' }>,
): Promise<RefreshStore> {
  const pool = new Pool({ connectionString: config.postgresUrl.expose() });
  pool.on('error', (error) => {
    console.error(`Postgres refresh pool error (${storeErrorCode(error)})`);
  });
  const db: SqlDatabase = {
    query: async <Row extends Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: Row[] }> => {
      const result = await pool.query<Row>(sql, params);
      return { rows: result.rows };
    },
    transaction: async <T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const value = await fn({
          query: async <Row extends Record<string, unknown>>(
            sql: string,
            params?: unknown[],
          ): Promise<{ rows: Row[] }> => {
            const result = await client.query<Row>(sql, params);
            return { rows: result.rows };
          },
        });
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
  try {
    const store = await createPostgresRefreshStore(db);
    return withClose(store, () => pool.end());
  } catch (error) {
    await pool.end().catch(() => undefined);
    console.error(
      `Postgres refresh store connection failed (${storeErrorCode(error)}). Check LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL.`,
    );
    throw new Error('Postgres refresh store is unavailable');
  }
}

async function ensureGrantTable(db: SqlQueryable): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
      grant_id text PRIMARY KEY,
      generation bigint NOT NULL,
      client_id text NOT NULL,
      client_kind text NOT NULL CHECK (client_kind IN ('dynamic', 'managed')),
      resource text NOT NULL,
      encrypted_refresh_token text NOT NULL,
      expires_at_ms bigint NOT NULL,
      idle_expires_at_ms bigint NOT NULL,
      effective_expires_at_ms bigint NOT NULL,
      refreshing_since_ms bigint
    )`,
  );
  await db.query(
    `CREATE INDEX IF NOT EXISTS ${TABLE}_effective_idx ON ${TABLE} (effective_expires_at_ms)`,
  );
}

class PostgresRefreshStore implements RefreshStore {
  constructor(private readonly db: SqlDatabase) {}

  async insert(grant: RefreshGrant): Promise<void> {
    await this.failAsStore(async () => {
      // Sweeping is best effort; a failed sweep must not block a new session.
      await ignoreRefreshStoreError(this.sweep());
      const inserted = await this.db.query<{ grant_id: string }>(
        `INSERT INTO ${TABLE} (${COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (grant_id) DO NOTHING
         RETURNING grant_id`,
        rowValues(grant.id, toStoredGrant(grant)),
      );
      if (!inserted.rows[0]) {
        throw new RefreshStoreError('Refresh grant already exists');
      }
    });
  }

  /** Read, decide, and write in one transaction. `FOR UPDATE` serializes concurrent refreshes. */
  async transact<T>(grantId: string, step: GrantStep<T>): Promise<T> {
    return this.failAsStore(() =>
      this.db.transaction(async (tx) => {
        const found = await tx.query<GrantRow>(
          `SELECT ${COLUMNS} FROM ${TABLE} WHERE grant_id = $1 FOR UPDATE`,
          [grantId],
        );
        const row = found.rows[0];
        const current = row ? fromStoredGrant(grantId, mapRow(row)) : undefined;
        const { update, result } = step(current);
        if (current !== undefined && update.kind === 'put') {
          await tx.query(
            `UPDATE ${TABLE}
             SET generation = $2, client_id = $3, client_kind = $4, resource = $5,
                 encrypted_refresh_token = $6, expires_at_ms = $7, idle_expires_at_ms = $8,
                 effective_expires_at_ms = $9, refreshing_since_ms = $10
             WHERE grant_id = $1`,
            rowValues(grantId, toStoredGrant(update.grant)),
          );
        }
        if (current !== undefined && update.kind === 'delete') {
          await tx.query(`DELETE FROM ${TABLE} WHERE grant_id = $1`, [grantId]);
        }
        return result;
      }),
    );
  }

  private failAsStore<T>(fn: () => Promise<T>): Promise<T> {
    return wrapStoreError('Postgres refresh store request failed', fn);
  }

  /** Drops at most 400 expired grants. Runs only on insert, the one write that adds rows. */
  private sweep(): Promise<void> {
    return wrapStoreError('Postgres refresh sweep failed', async () => {
      await this.db.query(
        `DELETE FROM ${TABLE}
         WHERE ctid IN (
           SELECT ctid FROM ${TABLE} WHERE effective_expires_at_ms < $1 ORDER BY ctid LIMIT ${SWEEP_BATCH}
         )`,
        [Date.now()],
      );
    });
  }
}

function rowValues(grantId: string, stored: StoredGrant): unknown[] {
  return [
    grantId,
    stored.generation,
    stored.clientId,
    stored.clientKind,
    stored.resource,
    stored.encryptedRefreshToken,
    stored.expiresAtMs,
    stored.idleExpiresAtMs,
    stored.effectiveExpiresAtMs,
    stored.refreshingSinceMs,
  ];
}

/** Postgres returns bigint columns as strings. `parseStoredGrant` rejects anything not a safe integer. */
function mapRow(row: GrantRow): StoredGrant {
  return parseStoredGrant({
    generation: Number(row.generation),
    clientId: row.client_id,
    clientKind: row.client_kind,
    resource: row.resource,
    encryptedRefreshToken: row.encrypted_refresh_token,
    expiresAtMs: Number(row.expires_at_ms),
    idleExpiresAtMs: Number(row.idle_expires_at_ms),
    effectiveExpiresAtMs: Number(row.effective_expires_at_ms),
    refreshingSinceMs: row.refreshing_since_ms === null ? null : Number(row.refreshing_since_ms),
  });
}
