import { describe, expect, it } from 'vitest';

import {
  allowedResourceOrigins,
  matchInvokeOrigin,
  originFromHostHeader,
  parseInvokeOrigins,
  requestProtocol,
  resourceOriginForRequest,
} from './invoke-origins.js';

import type { IncomingMessage } from 'node:http';

const ILB = 'http://mcp.ilb.internal';

describe('parseInvokeOrigins', () => {
  it('returns empty when unset or blank', () => {
    expect(parseInvokeOrigins(undefined, 'https://mcp.example.com')).toEqual([]);
    expect(parseInvokeOrigins('  ', 'https://mcp.example.com')).toEqual([]);
  });

  it('parses comma-separated https and loopback http origins and skips the public URL', () => {
    const parsed = parseInvokeOrigins(
      ' https://mcp.ilb.internal, https://mcp.example.com, http://127.0.0.1:8080, http://[::1]:8080 ',
      'https://mcp.example.com',
    );
    expect(parsed.map((origin) => origin.origin)).toEqual([
      'https://mcp.ilb.internal',
      'http://127.0.0.1:8080',
      'http://[::1]:8080',
    ]);
  });

  it('refuses a non-loopback http origin: OAuth needs TLS', () => {
    expect(() => parseInvokeOrigins(ILB, 'https://mcp.example.com')).toThrow(
      /must be https, or http on loopback/,
    );
  });

  it('strips default ports so https://host:443 matches https://host', () => {
    const parsed = parseInvokeOrigins('https://mcp.ilb.internal:443', 'https://mcp.example.com');
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.origin).toBe('https://mcp.ilb.internal');
  });

  it('rejects a path, query, fragment, or non-http scheme', () => {
    expect(() =>
      parseInvokeOrigins('https://mcp.ilb.internal/v1', 'https://mcp.example.com'),
    ).toThrow(/without a path/);
    expect(() => parseInvokeOrigins('not-a-url', 'https://mcp.example.com')).toThrow(
      /absolute http\(s\) origins/,
    );
    expect(() => parseInvokeOrigins('ftp://mcp.ilb.internal', 'https://mcp.example.com')).toThrow(
      /absolute http\(s\) origins/,
    );
  });
});

describe('originFromHostHeader / matchInvokeOrigin', () => {
  // Matching only; parseInvokeOrigins would refuse this cleartext origin.
  const invokeOrigins = [new URL(ILB)];

  it('matches Host + http scheme to the listed origin', () => {
    expect(matchInvokeOrigin('mcp.ilb.internal', 'http', invokeOrigins)?.origin).toBe(ILB);
  });

  it('does not match the same hostname on a different port', () => {
    expect(matchInvokeOrigin('mcp.ilb.internal:9999', 'http', invokeOrigins)).toBeUndefined();
  });

  it('does not match https when the listed origin is http', () => {
    expect(matchInvokeOrigin('mcp.ilb.internal', 'https', invokeOrigins)).toBeUndefined();
  });

  it('does not match the public hostname', () => {
    expect(matchInvokeOrigin('mcp.example.com', 'https', invokeOrigins)).toBeUndefined();
  });

  it('does not parse Host when the extra-origin list is empty', () => {
    expect(matchInvokeOrigin('mcp.ilb.internal', 'http', [])).toBeUndefined();
  });

  it('treats non-https protocol as http', () => {
    expect(originFromHostHeader('mcp.ilb.internal', 'http')?.origin).toBe(ILB);
    expect(originFromHostHeader('mcp.ilb.internal', 'bogus')?.origin).toBe(ILB);
  });
});

describe('requestProtocol', () => {
  it('prefers the first X-Forwarded-Proto value', () => {
    expect(
      requestProtocol({
        headers: { 'x-forwarded-proto': 'https, http' },
        socket: {},
      } as unknown as IncomingMessage),
    ).toBe('https');
    expect(
      requestProtocol({
        headers: { 'x-forwarded-proto': 'http' },
        socket: { encrypted: true },
      } as unknown as IncomingMessage),
    ).toBe('http');
  });

  it('falls back to TLS then http', () => {
    expect(
      requestProtocol({
        headers: {},
        socket: { encrypted: true },
      } as unknown as IncomingMessage),
    ).toBe('https');
    expect(
      requestProtocol({
        headers: {},
        socket: {},
      } as unknown as IncomingMessage),
    ).toBe('http');
  });
});

describe('allowedResourceOrigins / resourceOriginForRequest', () => {
  it('strips a default port from the configured public URL', () => {
    expect(allowedResourceOrigins('https://mcp.example.com:443', [])).toEqual([
      'https://mcp.example.com',
    ]);
    expect(
      resourceOriginForRequest(
        { headers: { host: 'mcp.example.com' }, socket: {} } as unknown as IncomingMessage,
        [],
        'https://mcp.example.com:443',
      ),
    ).toBe('https://mcp.example.com');
  });
});
