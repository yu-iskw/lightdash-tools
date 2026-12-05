import { describe, expect, it } from 'vitest';

import { findInvalidParam, grantBrokerScope, isValidScopeSyntax } from './oauth-params.js';
import { isAllowedClientRedirectUri, redirectUriMatches } from './redirect-uri.js';

describe('client redirect URIs', () => {
  it.each([
    ['https://client.example/cb', true],
    ['http://127.0.0.1:8787/cb', true],
    ['http://localhost:8787/cb', true],
    ['cursor://anysphere.cursor-mcp/oauth/callback', true],
    ['http://client.example/cb', false],
    ['https://client.example/cb#frag', false],
    ['https://user:pw@client.example/cb', false],
    ['javascript:alert(1)', false],
    ['data:text/html,x', false],
    ['file:///etc/passwd', false],
    [`https://client.example/${'a'.repeat(2048)}`, false],
    ['not a url', false],
  ])('%s → %s', (uri, allowed) => {
    expect(isAllowedClientRedirectUri(uri)).toBe(allowed);
  });

  it('lets only operator loopback IP registrations vary the port', () => {
    const vary = { allowLoopbackPortVariation: true };
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb', vary)).toBe(true);
    expect(redirectUriMatches('http://[::1]:1/cb', 'http://[::1]:2/cb', vary)).toBe(true);
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/other', vary)).toBe(
      false,
    );
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb?x=1', vary)).toBe(
      false,
    );
    expect(redirectUriMatches('http://localhost:1/cb', 'http://localhost:2/cb', vary)).toBe(false);
    expect(
      redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb', {
        allowLoopbackPortVariation: false,
      }),
    ).toBe(false);
  });
});

describe('OAuth parameters', () => {
  it('flags duplicated singletons and oversized values', () => {
    expect(findInvalidParam(new URLSearchParams('client_id=a&scope=b'))).toBeUndefined();
    expect(findInvalidParam(new URLSearchParams('client_id=a&client_id=b'))).toBe('client_id');
    expect(findInvalidParam(new URLSearchParams(`extra=${'x'.repeat(16 * 1024 + 1)}`))).toBe(
      'extra',
    );
  });

  it('validates scope syntax and grants only supported scopes', () => {
    expect(isValidScopeSyntax('mcp:read mcp:write')).toBe(true);
    expect(isValidScopeSyntax('a  b')).toBe(false);
    expect(isValidScopeSyntax('a"b')).toBe(false);
    expect(grantBrokerScope('b a c a', ['a', 'b'])).toBe('a b');
    expect(grantBrokerScope('offline_access', [])).toBeUndefined();
    expect(grantBrokerScope(undefined, ['a'])).toBeUndefined();
  });
});
