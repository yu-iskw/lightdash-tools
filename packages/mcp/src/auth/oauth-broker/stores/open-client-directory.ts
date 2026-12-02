import { decodeStoreKey } from '../../../config/oauth-store-key.js';
import { createSealedClientDirectory } from '../client-directory.js';

import { openFirestoreClientKv, openPostgresClientKv, openRedisClientKv } from './client-kv.js';

import type { McpHttpConfig } from '../../../config/load-mcp-config.js';
import type { ClientDirectory, ClientKv } from '../client-directory.js';

/** Opens the DCR directory for the same store as refresh. Undefined when refresh is off. */
export async function openClientDirectory(
  config: McpHttpConfig,
): Promise<ClientDirectory | undefined> {
  const refresh = config.oauthRefresh;
  if (!refresh || refresh.kind === 'sealed') return undefined;

  const key = decodeStoreKey(refresh.key.expose());
  const opened = await openKv(refresh);
  const directory = createSealedClientDirectory(opened.kv, { key });
  return { ...directory, close: opened.close };
}

async function openKv(
  refresh: Exclude<NonNullable<McpHttpConfig['oauthRefresh']>, { kind: 'sealed' }>,
): Promise<{ kv: ClientKv; close: () => Promise<void> }> {
  switch (refresh.kind) {
    case 'postgres':
      return openPostgresClientKv(refresh);
    case 'redis':
      return openRedisClientKv(refresh);
    case 'firestore':
      return openFirestoreClientKv(refresh);
    default: {
      const unreachable: never = refresh;
      return unreachable;
    }
  }
}
