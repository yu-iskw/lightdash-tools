import { openFirestoreRefreshStore } from './firestore.js';
import { openPostgresRefreshStore } from './postgres.js';
import { openRedisRefreshStore } from './redis.js';

import type { McpHttpConfig } from '../../../config/load-mcp-config.js';
import type { RefreshStore } from '../refresh-store.js';

/** Opens the configured refresh store. Returns undefined when refresh is off. */
export async function openRefreshStore(config: McpHttpConfig): Promise<RefreshStore | undefined> {
  const refresh = config.oauthRefresh;
  if (!refresh || refresh.kind === 'sealed') return undefined;

  switch (refresh.kind) {
    case 'postgres':
      return openPostgresRefreshStore(refresh);
    case 'redis':
      return openRedisRefreshStore(refresh);
    case 'firestore':
      return openFirestoreRefreshStore(refresh);
    default: {
      const unreachable: never = refresh;
      return unreachable;
    }
  }
}
