import { SecretString } from '@lightdash-tools/client';
import { describe, expect, it } from 'vitest';

import { makeTestMcpHttpConfig } from '../../config/test-mcp-http-config.js';

import { InMemoryOAuthBrokerStore } from './pending-store.js';
import { createSealedClientCodec } from './sealed-client.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';

function config(): McpHttpConfig {
  return makeTestMcpHttpConfig({
    oauthClientId: 'ld-client',
    oauthClientSecret: new SecretString('ld-secret'),
  });
}

describe('sealed client ids', () => {
  it('resolves a client id in a new process, including one issued two days ago', async () => {
    const httpConfig = config();
    const codec = createSealedClientCodec(httpConfig);
    const issuer = new InMemoryOAuthBrokerStore({ sealedClients: codec });
    const registered = await issuer.registerClient([
      'https://client.example/callback',
      'http://127.0.0.1:8787/callback',
    ]);
    expect(registered?.clientId.startsWith('ldmcpc1.')).toBe(true);

    const restarted = new InMemoryOAuthBrokerStore({
      sealedClients: createSealedClientCodec(httpConfig),
    });
    const restored = await restarted.getClient(registered!.clientId);
    expect(restored?.redirectUris.has('https://client.example/callback')).toBe(true);
    expect(restored?.redirectUris.has('http://127.0.0.1:8787/callback')).toBe(true);

    const stale = codec.seal({
      redirectUris: ['https://client.example/callback'],
      createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
    });
    expect(
      (await restarted.getClient(stale))?.redirectUris.has('https://client.example/callback'),
    ).toBe(true);
  });

  it('rejects a tampered redirect list and an unknown prefix', async () => {
    const codec = createSealedClientCodec(config());
    const store = new InMemoryOAuthBrokerStore({ sealedClients: codec });
    const registered = await store.registerClient(['https://client.example/callback']);
    const clientId = registered!.clientId;
    const parts = clientId.split('.');
    const ciphertext = parts[2] ?? '';
    parts[2] = `${ciphertext.slice(0, 4)}${ciphertext[4] === 'A' ? 'B' : 'A'}${ciphertext.slice(5)}`;
    expect(await store.getClient(parts.join('.'))).toBeUndefined();
    expect(await store.getClient('not-a-sealed-client')).toBeUndefined();
  });

  it('refuses to combine a client directory with sealed ids', () => {
    const directory = {
      async put(): Promise<void> {
        return undefined;
      },
      async get(): Promise<undefined> {
        return undefined;
      },
      async delete(): Promise<void> {
        return undefined;
      },
    };
    expect(
      () =>
        new InMemoryOAuthBrokerStore({
          clientDirectory: directory,
          sealedClients: createSealedClientCodec(config()),
        }),
    ).toThrow(/cannot both be set/);
  });
});
