import { createHash } from 'node:crypto';

import { ClientCryptoError, decryptClientRecord, encryptClientRecord } from './client-crypto.js';

import type { ClientRecordContext } from './client-crypto.js';

/** A restarted process must not revive a client the in-memory map would already have dropped. */
export const CLIENT_DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000;

/** Dynamic client registration row. Redirect URIs are not secret; the tag protects them. */
export interface StoredClient {
  clientId: string;
  redirectUris: readonly string[];
  createdAt: number;
}

/**
 * Durable DCR clients. Separate from `RefreshStore`: these rows are not single-use handles.
 * Absent when `LIGHTDASH_TOOLS_OAUTH_STORE` is unset.
 */
export interface ClientDirectory {
  put(client: StoredClient): Promise<void>;
  /** Returns undefined on a miss, expiry, or a row whose authentication tag fails. */
  get(clientId: string): Promise<StoredClient | undefined>;
  delete(clientId: string): Promise<void>;
  close?(): Promise<void>;
}

function clientKeyDigest(clientId: string): string {
  return createHash('sha256').update(clientId, 'utf8').digest('hex');
}

/** Byte store used by the Redis, Postgres, and Firestore adapters. */
export interface ClientKv {
  put(id: string, body: string, ttlSeconds: number): Promise<void>;
  get(id: string): Promise<string | undefined>;
  delete(id: string): Promise<void>;
}

interface ClientBlob {
  createdAt: number;
  redirectUris: string[];
  sealed: string;
}

export interface EncryptedClientDirectoryOptions {
  key: Buffer;
  ttlMs?: number;
  now?: () => number;
}

/** Authenticates each row with the store key. A bad tag deletes the row and returns a miss. */
export function createEncryptedClientDirectory(
  kv: ClientKv,
  options: EncryptedClientDirectoryOptions,
): ClientDirectory {
  const ttlMs = options.ttlMs ?? CLIENT_DIRECTORY_TTL_MS;
  const now = options.now ?? Date.now;

  return {
    async put(client: StoredClient): Promise<void> {
      const redirectUris = [...client.redirectUris].sort();
      const context: ClientRecordContext = {
        clientId: client.clientId,
        redirectUris,
        createdAt: client.createdAt,
      };
      const body = JSON.stringify({
        createdAt: client.createdAt,
        redirectUris,
        sealed: encryptClientRecord(options.key, context),
      });
      const remainingMs = client.createdAt + ttlMs - now();
      const ttlSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
      await kv.put(clientKeyDigest(client.clientId), body, ttlSeconds);
    },

    async get(clientId: string): Promise<StoredClient | undefined> {
      const id = clientKeyDigest(clientId);
      const raw = await kv.get(id);
      if (raw === undefined) return undefined;
      const parsed = parseBlob(raw);
      if (!parsed || parsed.createdAt + ttlMs <= now()) {
        await kv.delete(id);
        return undefined;
      }
      try {
        decryptClientRecord(options.key, parsed.sealed, {
          clientId,
          redirectUris: parsed.redirectUris,
          createdAt: parsed.createdAt,
        });
      } catch (error) {
        if (!(error instanceof ClientCryptoError)) throw error;
        await kv.delete(id);
        return undefined;
      }
      return { clientId, redirectUris: parsed.redirectUris, createdAt: parsed.createdAt };
    },

    async delete(clientId: string): Promise<void> {
      await kv.delete(clientKeyDigest(clientId));
    },
  };
}

function parseBlob(raw: string): ClientBlob | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const blob = value as Record<string, unknown>;
  if (typeof blob.createdAt !== 'number' || !Number.isSafeInteger(blob.createdAt)) return undefined;
  if (typeof blob.sealed !== 'string') return undefined;
  if (!Array.isArray(blob.redirectUris)) return undefined;
  if (!blob.redirectUris.every((uri) => typeof uri === 'string')) return undefined;
  return {
    createdAt: blob.createdAt,
    redirectUris: blob.redirectUris,
    sealed: blob.sealed,
  };
}

/** In-memory `ClientKv` for encrypted-directory tests. */
export class InMemoryClientKv implements ClientKv {
  readonly rows = new Map<string, string>();

  async put(id: string, body: string, _ttlSeconds: number): Promise<void> {
    this.rows.set(id, body);
  }

  async get(id: string): Promise<string | undefined> {
    return this.rows.get(id);
  }

  async delete(id: string): Promise<void> {
    this.rows.delete(id);
  }
}
