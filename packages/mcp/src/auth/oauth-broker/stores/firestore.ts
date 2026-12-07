import { Firestore } from '@google-cloud/firestore';

import {
  fromStoredGrant,
  ignoreRefreshStoreError,
  parseStoredGrant,
  RefreshStoreError,
  toStoredGrant,
  withClose,
  wrapStoreError,
} from '../refresh-store.js';

import type { OAuthRefreshConfig } from '../../../config/load-mcp-config.js';
import type { RefreshGrant } from '../refresh-grant-state.js';
import type { GrantStep, RefreshStore, StoredGrant } from '../refresh-store.js';

const SWEEP_BATCH = 400;

/** Transactional document API. Firestore and the conformance double both implement it. */
export interface RefreshDocTransaction {
  get(id: string): Promise<StoredGrant | undefined>;
  set(id: string, doc: StoredGrant): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface RefreshDocumentStore {
  runTransaction<T>(fn: (tx: RefreshDocTransaction) => Promise<T>): Promise<T>;
  /** Deletes grant documents whose effective expiry is before `beforeMs`. */
  deleteExpired(beforeMs: number): Promise<void>;
}

export function createFirestoreRefreshStore(documents: RefreshDocumentStore): RefreshStore {
  return new FirestoreRefreshStore(documents);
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
            return parseStoredGrant(snap.data());
          },
          async set(id, doc) {
            tx.set(collection.doc(id), doc);
          },
          async delete(id) {
            tx.delete(collection.doc(id));
          },
        }),
      );
    },
    async deleteExpired(beforeMs) {
      const snap = await collection
        .where('effectiveExpiresAtMs', '<', beforeMs)
        .limit(SWEEP_BATCH)
        .get();
      if (snap.empty) return;
      const batch = db.batch();
      for (const doc of snap.docs) batch.delete(doc.ref);
      await batch.commit();
    },
  };
}

class FirestoreRefreshStore implements RefreshStore {
  constructor(private readonly documents: RefreshDocumentStore) {}

  async insert(grant: RefreshGrant): Promise<void> {
    await this.failAsStore(async () => {
      // Sweeping is best effort; a failed sweep must not block a new session.
      await ignoreRefreshStoreError(this.sweep());
      await this.documents.runTransaction(async (tx) => {
        if ((await tx.get(grant.id)) !== undefined) {
          throw new RefreshStoreError('Refresh grant already exists');
        }
        await tx.set(grant.id, toStoredGrant(grant));
      });
    });
  }

  /** Firestore re-runs the callback on contention, so the step must stay pure. */
  async transact<T>(grantId: string, step: GrantStep<T>): Promise<T> {
    return this.failAsStore(() =>
      this.documents.runTransaction(async (tx) => {
        const stored = await tx.get(grantId);
        const current = stored === undefined ? undefined : fromStoredGrant(grantId, stored);
        const { update, result } = step(current);
        if (current !== undefined && update.kind === 'put') {
          await tx.set(grantId, toStoredGrant(update.grant));
        }
        if (current !== undefined && update.kind === 'delete') {
          await tx.delete(grantId);
        }
        return result;
      }),
    );
  }

  private failAsStore<T>(fn: () => Promise<T>): Promise<T> {
    return wrapStoreError('Firestore refresh store request failed', fn);
  }

  private sweep(): Promise<void> {
    return wrapStoreError('Firestore refresh sweep failed', () =>
      this.documents.deleteExpired(Date.now()),
    );
  }
}
