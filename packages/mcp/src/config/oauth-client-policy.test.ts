import { describe, expect, it } from 'vitest';

import { resolveOAuthClientPolicy } from './oauth-client-policy.js';

const FILE = JSON.stringify({
  clients: [
    {
      client_id: 'claude-code',
      client_name: 'Claude Code',
      redirect_uris: ['http://127.0.0.1:8787/callback'],
    },
  ],
});

function resolve(env: Record<string, string>, file = FILE) {
  return resolveOAuthClientPolicy(env, true, () => file);
}

describe('resolveOAuthClientPolicy', () => {
  it('loads managed clients and allows skip only without dynamic registration', () => {
    expect(
      resolve({
        LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE: '/etc/clients.json',
        LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION: 'false',
        LIGHTDASH_TOOLS_OAUTH_CONSENT: 'skip',
      }),
    ).toEqual({
      dynamicRegistration: false,
      consent: 'skip',
      managedClients: [
        {
          clientId: 'claude-code',
          clientName: 'Claude Code',
          redirectUris: ['http://127.0.0.1:8787/callback'],
        },
      ],
    });
  });

  it('requires a managed client when dynamic registration is off', () => {
    expect(() => resolve({ LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION: 'false' })).toThrow(
      'requires at least one client',
    );
  });

  it.each([
    [
      'unknown field',
      {
        clients: [
          { client_id: 'abc', client_name: 'x', redirect_uris: ['https://a.example/cb'], extra: 1 },
        ],
      },
    ],
    [
      'bad client id',
      { clients: [{ client_id: 'a', client_name: 'x', redirect_uris: ['https://a.example/cb'] }] },
    ],
    [
      'bad redirect',
      { clients: [{ client_id: 'abc', client_name: 'x', redirect_uris: ['javascript:alert(1)'] }] },
    ],
    ['no redirects', { clients: [{ client_id: 'abc', client_name: 'x', redirect_uris: [] }] }],
    [
      'duplicate ids',
      {
        clients: [
          { client_id: 'abc', client_name: 'x', redirect_uris: ['https://a.example/cb'] },
          { client_id: 'abc', client_name: 'y', redirect_uris: ['https://b.example/cb'] },
        ],
      },
    ],
  ])('rejects a managed-clients file with %s', (_label, body) => {
    expect(() =>
      resolve({ LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE: '/f' }, JSON.stringify(body)),
    ).toThrow('LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE');
  });

  it('rejects unreadable or non-JSON files and bad booleans', () => {
    expect(() =>
      resolveOAuthClientPolicy({ LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE: '/f' }, true, () => {
        throw new Error('ENOENT');
      }),
    ).toThrow('could not be read');
    expect(() => resolve({ LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE: '/f' }, '{')).toThrow(
      'LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE',
    );
    expect(() => resolve({ LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION: 'maybe' })).toThrow(
      'LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION',
    );
  });
});
