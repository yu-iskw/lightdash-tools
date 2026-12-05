/**
 * In-memory OAuthBrokerStore unit tests (ADR-0019).
 * Redis backend removed per ADR-0019; always memory.
 */

import { describe, expect, it, vi } from 'vitest';

import { authorizationRequestOf, InMemoryOAuthBrokerStore } from './pending-store.js';

const RESOURCE = 'https://mcp.example.com/semantic-layer/v1/mcp';

function pendingInput(clientId = 'c1') {
  return {
    clientId,
    redirectUri: 'http://127.0.0.1:1/cb',
    codeChallenge: 'ch',
    codeChallengeMethod: 'S256',
    resource: RESOURCE,
    browserBindingDigest: 'digest',
  };
}

describe('InMemoryOAuthBrokerStore', () => {
  it('createPending / takePending is single-use and keeps the MCP resource', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const pending = await store.createPending(pendingInput());
    expect(pending?.brokerState).toBeTruthy();
    expect(pending?.resource).toBe(RESOURCE);
    const taken = await store.takePending(pending!.brokerState, () => true);
    expect(taken.status === 'ok' && taken.value.clientId).toBe('c1');
    expect((await store.takePending(pending!.brokerState, () => true)).status).toBe('missing');
  });

  it('issueCode / takeCode is single-use and carries MCP resource/scope', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const pending = await store.createPending({ ...pendingInput(), scope: 'mcp:read' });
    const issued = await store.issueCode(pending!, { accessToken: 'tok' });
    expect(issued?.accessToken).toBe('tok');
    expect(issued?.resource).toBe(RESOURCE);
    expect(issued?.scope).toBe('mcp:read');
    const taken = await store.takeCode(issued!.code, () => true);
    expect(taken.status === 'ok' && taken.value.clientId).toBe('c1');
    expect((await store.takeCode(issued!.code, () => true)).status).toBe('replayed');
  });

  it('does not substitute a downstream token scope for the MCP scope', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const pending = await store.createPending({ ...pendingInput(), scope: 'mcp:write' });
    const issued = await store.issueCode(pending!, { accessToken: 'tok' });
    expect(issued?.scope).toBe('mcp:write');
  });

  it('takeCode leaves a rejected code redeemable and marks a redeemed one as replayed', async () => {
    const store = new InMemoryOAuthBrokerStore({ codeTtlMs: 60_000 });
    const pending = await store.createPending(pendingInput());
    const issued = await store.issueCode(pending!, { accessToken: 'tok' });
    expect((await store.takeCode(issued!.code, () => false)).status).toBe('rejected');
    expect((await store.getCode(issued!.code))?.accessToken).toBe('tok');

    // The family id is recorded at take time, before the refresh record is written.
    expect((await store.takeCode(issued!.code, () => true, 'family-1')).status).toBe('ok');
    expect(await store.getCode(issued!.code)).toBeUndefined();
    expect(await store.codeReplayed(issued!.code)).toBe(false);
    expect(await store.takeCode(issued!.code, () => true)).toEqual({
      status: 'replayed',
      familyId: 'family-1',
    });
    expect(await store.codeReplayed(issued!.code)).toBe(true);
  });

  it('expires codes and replay markers at the code TTL boundary', async () => {
    let now = 1_000_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const store = new InMemoryOAuthBrokerStore({ codeTtlMs: 1_000 });
    const pending = await store.createPending(pendingInput());
    const issued = await store.issueCode(pending!, { accessToken: 'tok' });
    now += 1_000;
    expect((await store.takeCode(issued!.code, () => true)).status).toBe('missing');
    spy.mockRestore();
  });

  it('consent challenges are single-use and guarded by the predicate', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const consent = await store.createConsent({
      ...authorizationRequestOf(pendingInput()),
      cookieDigest: 'cookie',
    });
    expect(consent?.consentId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await store.takeConsent(consent!.consentId, () => false)).status).toBe('rejected');
    expect((await store.takeConsent(consent!.consentId, () => true)).status).toBe('ok');
    expect((await store.takeConsent(consent!.consentId, () => true)).status).toBe('missing');
  });

  it('enforces maxConsents', async () => {
    const store = new InMemoryOAuthBrokerStore({ maxConsents: 1 });
    const request = authorizationRequestOf(pendingInput());
    expect(await store.createConsent({ ...request, cookieDigest: 'a' })).toBeDefined();
    expect(await store.createConsent({ ...request, cookieDigest: 'b' })).toBeUndefined();
  });

  it('getCode / deleteCode still work for peek diagnostics', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const pending = await store.createPending(pendingInput());
    const issued = await store.issueCode(pending!, { accessToken: 'tok' });
    expect((await store.getCode(issued!.code))?.clientId).toBe('c1');
    await store.deleteCode(issued!.code);
    expect(await store.getCode(issued!.code)).toBeUndefined();
  });

  it('registerClient binds exact redirect URIs', async () => {
    const store = new InMemoryOAuthBrokerStore();
    const client = await store.registerClient(['http://127.0.0.1:8787/cb']);
    expect(client).toBeDefined();
    expect(
      await store.isRedirectAllowedForClient(client!.clientId, 'http://127.0.0.1:8787/cb'),
    ).toBe(true);
    expect(
      await store.isRedirectAllowedForClient(client!.clientId, 'https://evil.example/cb'),
    ).toBe(false);
  });

  it('enforces maxPending after cleanup', async () => {
    const store = new InMemoryOAuthBrokerStore({ maxPending: 1 });
    const first = await store.createPending(pendingInput());
    expect(first).toBeDefined();
    expect(await store.createPending(pendingInput('c2'))).toBeUndefined();
  });

  it('enforces maxClients', async () => {
    const store = new InMemoryOAuthBrokerStore({ maxClients: 1 });
    expect(await store.registerClient(['http://127.0.0.1:1/cb'])).toBeDefined();
    expect(await store.registerClient(['http://127.0.0.1:1/cb2'])).toBeUndefined();
  });
});
