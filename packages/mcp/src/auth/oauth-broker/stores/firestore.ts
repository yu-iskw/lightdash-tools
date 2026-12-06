import { Firestore } from '@google-cloud/firestore';

import {
  ignoreRefreshStoreError,
  RefreshStoreError,
  sessionEndMs,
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

export interface RefreshDocument {
  familyId: string;
  firstIssuedAtMs: number;
  clientId: string;
  clientKind: OAuthClientKind;
  resource: string;
  encryptedRefreshToken: string;
  consumedAtMs: number | null;
}

/** Transactional document API. Firestore and the conformance double both implement it. */
export interface RefreshDocTransaction {
  get(id: string): Promise<RefreshDocument | undefined>;
  set(id: string, doc: RefreshDocument): Promise<void>;
  delete(id: string): Promise<void>;
  idsByFamily(familyId: string): Promise<string[]>;
}

export interface RefreshDocumentStore {
  runTransaction<T>(fn: (tx: RefreshDocTransaction) => Promise<T>): Promise<T>;
  /** Deletes handle documents whose session start is before `beforeMs`. */
  deleteExpired(beforeMs: number): Promise<void>;
}

const REVOKED_PREFIX = 'revoked:';
const REVOKE_BATCH = 400;

export function createFirestoreRefreshStore(
  documents: RefreshDocumentStore,
  options: { maxSessionSeconds: number },
): RefreshStore {
  return new FirestoreRefreshStore(documents, options.maxSessionSeconds);
}

export async function openFirestoreRefreshStore(
  config: Extract<OAuthRefreshConfig, { kind: 'firestore' }>,
): Promise<RefreshStore> {
  const db = new Firestore({ projectId: config.firestoreProjectId });
  try {
    await db.collection(config.firestoreCollection).limit(1).get();
  } catch (error) {
    await db.terminate().catch(() => undefined);
    const name = error instanceof Error ? error.name : 'Error';
    console.error(`Firestore refresh store connection failed (${name})`);
    throw new Error('Firestore refresh store is unavailable');
  }
  const store = createFirestoreRefreshStore(
    createFirestoreDocumentStore(db, config.firestoreCollection),
    { maxSessionSeconds: config.maxSessionSeconds },
  );
  return withClose(store, () => db.terminate());
}

function createFirestoreDocumentStore(db: Firestore, collectionName: string): RefreshDocumentStore {
  const collection = db.collection(collectionName);
  return {
    async runTransaction(fn) {
      return db.runTransaction(async (tx) =>
        fn({
          async get(id) {
            const snap = await tx.get(collection.doc(id));
            if (!snap.exists) return undefined;
            return parseDocument(snap.data());
          },
          async set(id, doc) {
            tx.set(collection.doc(id), doc);
          },
          async delete(id) {
            tx.delete(collection.doc(id));
          },
          async idsByFamily(familyId) {
            const snap = await tx.get(
              collection.where('familyId', '==', familyId).limit(REVOKE_BATCH),
            );
            return snap.docs.map((doc) => doc.id);
          },
        }),
      );
    },
    async deleteExpired(beforeMs) {
      const snap = await collection
        .where('firstIssuedAtMs', '<', beforeMs)
        .limit(REVOKE_BATCH)
        .get();
      if (snap.empty) return;
      const batch = db.batch();
      for (const doc of snap.docs) batch.delete(doc.ref);
      await batch.commit();
    },
  };
}

class FirestoreRefreshStore implements RefreshStore {
  constructor(
    private readonly documents: RefreshDocumentStore,
    private readonly maxSessionSeconds: number,
  ) {}

  async put(handleDigest: string, record: RefreshStoreRecord): Promise<void> {
    if (Date.now() > sessionEndMs(record.firstIssuedAtMs, this.maxSessionSeconds)) {
      throw new RefreshStoreError('Refresh session has ended');
    }
    await ignoreRefreshStoreError(this.sweep());
    await this.failAsStore(async () => {
      await this.documents.runTransaction(async (tx) => {
        const revoked = await tx.get(revokedDocId(record.familyId));
        if (revoked) throw new RefreshStoreError('Refresh family is revoked');
        await tx.set(handleDigest, toDocument(record, null));
      });
    });
  }

  async consume(handleDigest: string): Promise<ConsumeResult> {
    return this.failAsStore(async () => {
      const result = await this.documents.runTransaction(async (tx) => {
        const doc = await tx.get(handleDigest);
        if (!doc) return { status: 'missing' as const };
        const revoked = await tx.get(revokedDocId(doc.familyId));
        if (revoked) {
          await tx.delete(handleDigest);
          return { status: 'reused' as const, record: toRecord(doc) };
        }
        if (doc.consumedAtMs !== null) {
          return { status: 'reused' as const, record: toRecord(doc) };
        }
        await tx.set(handleDigest, { ...doc, consumedAtMs: Date.now() });
        return { status: 'ok' as const, record: toRecord(doc) };
      });
      await ignoreRefreshStoreError(this.sweep());
      return result;
    });
  }

  async release(handleDigest: string): Promise<void> {
    await this.failAsStore(() =>
      this.documents.runTransaction(async (tx) => {
        const doc = await tx.get(handleDigest);
        if (!doc) return;
        await tx.set(handleDigest, { ...doc, consumedAtMs: null });
      }),
    );
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.failAsStore(async () => {
      await this.documents.runTransaction(async (tx) => {
        await tx.set(revokedDocId(familyId), tombstone(familyId));
      });
      for (;;) {
        const deleted = await this.documents.runTransaction(async (tx) => {
          const ids = await tx.idsByFamily(familyId);
          const batch = ids.slice(0, REVOKE_BATCH);
          for (const id of batch) await tx.delete(id);
          return batch.length;
        });
        if (deleted === 0) break;
      }
    });
    await ignoreRefreshStoreError(this.sweep());
  }

  async delete(handleDigest: string): Promise<void> {
    await this.failAsStore(() =>
      this.documents.runTransaction(async (tx) => {
        await tx.delete(handleDigest);
      }),
    );
  }

  private failAsStore<T>(fn: () => Promise<T>): Promise<T> {
    return wrapStoreError('Firestore refresh store request failed', fn);
  }

  private sweep(): Promise<void> {
    const cutoff = Date.now() - this.maxSessionSeconds * 1000;
    return wrapStoreError('Firestore refresh sweep failed', () =>
      this.documents.deleteExpired(cutoff),
    );
  }
}

function revokedDocId(familyId: string): string {
  return `${REVOKED_PREFIX}${familyId}`;
}

function tombstone(familyId: string): RefreshDocument {
  return {
    familyId: revokedDocId(familyId),
    firstIssuedAtMs: Date.now(),
    clientId: '',
    clientKind: 'dynamic',
    resource: '',
    encryptedRefreshToken: '',
    consumedAtMs: null,
  };
}

function toDocument(record: RefreshStoreRecord, consumedAtMs: number | null): RefreshDocument {
  return {
    familyId: record.familyId,
    firstIssuedAtMs: record.firstIssuedAtMs,
    clientId: record.clientId,
    clientKind: record.clientKind,
    resource: record.resource,
    encryptedRefreshToken: record.encryptedRefreshToken,
    consumedAtMs,
  };
}

function toRecord(doc: RefreshDocument): RefreshStoreRecord {
  return {
    familyId: doc.familyId,
    firstIssuedAtMs: doc.firstIssuedAtMs,
    clientId: doc.clientId,
    clientKind: doc.clientKind,
    resource: doc.resource,
    encryptedRefreshToken: doc.encryptedRefreshToken,
  };
}

function parseDocument(value: unknown): RefreshDocument {
  if (!isRefreshDocument(value)) {
    throw new RefreshStoreError('Invalid Firestore refresh document');
  }
  return value;
}

function isOptionalTimestamp(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isRefreshDocument(value: unknown): value is RefreshDocument {
  if (typeof value !== 'object' || value === null) return false;
  const doc = value as Record<string, unknown>;
  return (
    typeof doc.familyId === 'string' &&
    typeof doc.firstIssuedAtMs === 'number' &&
    Number.isSafeInteger(doc.firstIssuedAtMs) &&
    typeof doc.clientId === 'string' &&
    (doc.clientKind === 'dynamic' || doc.clientKind === 'managed') &&
    typeof doc.resource === 'string' &&
    typeof doc.encryptedRefreshToken === 'string' &&
    isOptionalTimestamp(doc.consumedAtMs)
  );
}
