import { Pool } from 'pg';

import {
  ignoreRefreshStoreError,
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

const TABLE = 'lightdash_tools_oauth_refresh';
const FAMILY = 'lightdash_tools_oauth_refresh_family';
const SWEEP_BATCH = 400;

/** One statement: a failed read rolls the consume mark back with the update. */
const CONSUME_SQL = `WITH marked AS (
  UPDATE ${TABLE}
  SET consumed_at = now()
  WHERE handle_digest = $1 AND consumed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM ${FAMILY} AS family_row
      WHERE family_row.family_id = ${TABLE}.family_id
        AND family_row.revoked
    )
  RETURNING family_id, first_issued_at_ms, client_id, client_kind, resource, encrypted_refresh_token
)
SELECT 'ok' AS outcome, family_id, first_issued_at_ms,
       client_id, client_kind, resource, encrypted_refresh_token
FROM marked
UNION ALL
SELECT 'reused', family_id, first_issued_at_ms,
       client_id, client_kind, resource, encrypted_refresh_token
FROM ${TABLE}
WHERE handle_digest = $1
  AND NOT EXISTS (SELECT 1 FROM marked)`;

export interface SqlQueryable {
  query<Row extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

type StoredRow = {
  family_id: string;
  first_issued_at_ms: number | string;
  client_id: string;
  client_kind: string;
  resource: string;
  encrypted_refresh_token: string;
};

type ConsumeDecision = StoredRow & { outcome: string };

export async function createPostgresRefreshStore(
  db: SqlQueryable,
  options: { maxSessionSeconds: number },
): Promise<RefreshStore> {
  await ensureRefreshTable(db);
  return new PostgresRefreshStore(db, options.maxSessionSeconds);
}

export async function openPostgresRefreshStore(
  config: Extract<OAuthRefreshConfig, { kind: 'postgres' }>,
): Promise<RefreshStore> {
  const pool = new Pool({ connectionString: config.postgresUrl.expose() });
  pool.on('error', (error) => {
    console.error(`Postgres refresh pool error (${storeErrorCode(error)})`);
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
    const store = await createPostgresRefreshStore(db, {
      maxSessionSeconds: config.maxSessionSeconds,
    });
    return withClose(store, () => pool.end());
  } catch (error) {
    await pool.end().catch(() => undefined);
    console.error(
      `Postgres refresh store connection failed (${storeErrorCode(error)}). Check LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL.`,
    );
    throw new Error('Postgres refresh store is unavailable');
  }
}

async function ensureRefreshTable(db: SqlQueryable): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
      handle_digest text PRIMARY KEY,
      family_id text NOT NULL,
      first_issued_at_ms bigint NOT NULL,
      client_id text NOT NULL,
      client_kind text NOT NULL CHECK (client_kind IN ('dynamic', 'managed')),
      resource text NOT NULL,
      encrypted_refresh_token text NOT NULL,
      consumed_at timestamptz
    )`,
  );
  await db.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_family_idx ON ${TABLE} (family_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_issued_idx ON ${TABLE} (first_issued_at_ms)`);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${FAMILY} (
      family_id text PRIMARY KEY,
      revoked boolean NOT NULL,
      expires_at_ms bigint NOT NULL
    )`,
  );
  await db.query(`CREATE INDEX IF NOT EXISTS ${FAMILY}_expires_idx ON ${FAMILY} (expires_at_ms)`);
}

class PostgresRefreshStore implements RefreshStore {
  constructor(
    private readonly db: SqlQueryable,
    private readonly maxSessionSeconds: number,
  ) {}

  async put(handleDigest: string, record: RefreshStoreRecord): Promise<void> {
    this.assertSessionOpen(record.firstIssuedAtMs);
    await ignoreRefreshStoreError(this.sweep());
    await this.failAsStore(async () => {
      const inserted = await this.db.query<{ handle_digest: string }>(
        `WITH family_row AS (
          INSERT INTO ${FAMILY} (family_id, revoked, expires_at_ms)
          VALUES ($1, false, $2)
          ON CONFLICT (family_id) DO UPDATE SET family_id = EXCLUDED.family_id
          RETURNING revoked
        )
        INSERT INTO ${TABLE} (
          handle_digest, family_id, first_issued_at_ms,
          client_id, client_kind, resource, encrypted_refresh_token
        )
        SELECT $3, $1, $4, $5, $6, $7, $8
        FROM family_row
        WHERE revoked = false
        RETURNING handle_digest`,
        [
          record.familyId,
          this.expiresAt(record.firstIssuedAtMs),
          handleDigest,
          record.firstIssuedAtMs,
          record.clientId,
          record.clientKind,
          record.resource,
          record.encryptedRefreshToken,
        ],
      );
      if (!inserted.rows[0]) {
        throw new RefreshStoreError('Refresh family is revoked');
      }
    });
  }

  async consume(handleDigest: string): Promise<ConsumeResult> {
    return this.failAsStore(async () => {
      const decided = await this.db.query<ConsumeDecision>(CONSUME_SQL, [handleDigest]);
      await ignoreRefreshStoreError(this.sweep());
      const row = decided.rows[0];
      if (!row) return { status: 'missing' };
      if (row.outcome === 'reused') return { status: 'reused', record: mapRow(row) };
      return { status: 'ok', record: mapRow(row) };
    });
  }

  async release(handleDigest: string): Promise<void> {
    await this.failAsStore(async () => {
      await this.db.query(`UPDATE ${TABLE} SET consumed_at = NULL WHERE handle_digest = $1`, [
        handleDigest,
      ]);
    });
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.failAsStore(async () => {
      await this.db.query(
        `INSERT INTO ${FAMILY} (family_id, revoked, expires_at_ms)
         VALUES ($1, true, $2)
         ON CONFLICT (family_id) DO UPDATE SET revoked = true`,
        [familyId, this.expiresAt(Date.now())],
      );
      await this.db.query(`DELETE FROM ${TABLE} WHERE family_id = $1`, [familyId]);
    });
    await ignoreRefreshStoreError(this.sweep());
  }

  async delete(handleDigest: string): Promise<void> {
    await this.failAsStore(async () => {
      await this.db.query(`DELETE FROM ${TABLE} WHERE handle_digest = $1`, [handleDigest]);
    });
  }

  private failAsStore<T>(fn: () => Promise<T>): Promise<T> {
    return wrapStoreError('Postgres refresh store request failed', fn);
  }

  /** Drops at most 400 expired rows after the presented handle has been read. */
  private sweep(): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.maxSessionSeconds * 1000;
    return wrapStoreError('Postgres refresh sweep failed', async () => {
      await this.db.query(
        `DELETE FROM ${TABLE}
         WHERE ctid IN (
           SELECT ctid FROM ${TABLE} WHERE first_issued_at_ms < $1 ORDER BY ctid LIMIT ${SWEEP_BATCH}
         )`,
        [cutoff],
      );
      await this.db.query(
        `DELETE FROM ${FAMILY}
         WHERE ctid IN (
           SELECT ctid FROM ${FAMILY} WHERE expires_at_ms < $1 ORDER BY ctid LIMIT ${SWEEP_BATCH}
         )`,
        [now],
      );
    });
  }

  private assertSessionOpen(firstIssuedAtMs: number): void {
    if (Date.now() > sessionEndMs(firstIssuedAtMs, this.maxSessionSeconds)) {
      throw new RefreshStoreError('Refresh session has ended');
    }
  }

  private expiresAt(firstIssuedAtMs: number): number {
    return sessionEndMs(firstIssuedAtMs, this.maxSessionSeconds);
  }
}

function mapRow(row: StoredRow): RefreshStoreRecord {
  return {
    familyId: row.family_id,
    firstIssuedAtMs: asSafeInteger(row.first_issued_at_ms),
    clientId: row.client_id,
    clientKind: asClientKind(row.client_kind),
    resource: row.resource,
    encryptedRefreshToken: row.encrypted_refresh_token,
  };
}

function asClientKind(value: string): OAuthClientKind {
  if (value === 'dynamic' || value === 'managed') return value;
  throw new RefreshStoreError('Invalid refresh-store client kind');
}

function asSafeInteger(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new RefreshStoreError('Invalid refresh-store timestamp');
  }
  return parsed;
}
