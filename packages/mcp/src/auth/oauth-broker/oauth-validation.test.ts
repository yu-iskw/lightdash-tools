import { describe, expect, it } from 'vitest';

import { findInvalidParam } from './oauth-params.js';
import { isAllowedClientRedirectUri, redirectUriMatches } from './redirect-uri.js';

describe('client redirect URIs', () => {
  it.each([
    ['https://client.example/cb', true],
    ['http://127.0.0.1:8787/cb', true],
    ['http://localhost:8787/cb', true],
    ['http://[::1]:8787/cb', true],
    ['cursor://anysphere.cursor-mcp/oauth/callback', true],
    ['com.example.app:/oauth/callback', true],
    ['com.example.app://oauth/callback', true],
    ['http://client.example/cb', false],
    ['myapp://cb', false],
    ['mailto:attacker@example.com', false],
    ['tel:+15551234567', false],
    ['ftp://client.example/cb', false],
    ['ws://127.0.0.1/cb', false],
    ['vbscript:msgbox(1)', false],
    ['blob:https://client.example/uuid', false],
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

  it('lets a loopback redirect vary only its port (RFC 8252 §7.3)', () => {
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb')).toBe(true);
    expect(redirectUriMatches('http://[::1]:1/cb', 'http://[::1]:2/cb')).toBe(true);
    expect(redirectUriMatches('http://localhost:1/cb', 'http://localhost:2/cb')).toBe(true);
    expect(redirectUriMatches('http://localhost:1/cb', 'http://localhost/cb')).toBe(true);
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/other')).toBe(false);
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb?x=1')).toBe(false);
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://localhost:1/cb')).toBe(false);
    expect(redirectUriMatches('http://localhost:1/cb', 'https://localhost:1/cb')).toBe(false);
    expect(redirectUriMatches('https://client.example/cb', 'https://client.example:8443/cb')).toBe(
      false,
    );
  });
});

describe('OAuth parameters', () => {
  it('flags duplicated singletons and oversized values', () => {
    expect(findInvalidParam(new URLSearchParams('client_id=a&scope=b'))).toBeUndefined();
    expect(findInvalidParam(new URLSearchParams('scope=b&scope=c'))).toBe('scope');
    expect(findInvalidParam(new URLSearchParams('client_id=a&client_id=b'))).toBe('client_id');
    expect(findInvalidParam(new URLSearchParams(`extra=${'x'.repeat(16 * 1024 + 1)}`))).toBe(
      'extra',
    );
  });
});
