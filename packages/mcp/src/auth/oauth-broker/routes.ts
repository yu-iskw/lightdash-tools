import { randomUUID } from 'node:crypto';

import { listEnabledProfilePaths } from '../../config/enabled-profiles.js';
import {
  OAUTH_AUTHORIZATION_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CALLBACK_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
} from '../../config/env.js';
import { oauthClientPolicyOf } from '../../config/oauth-client-policy.js';
import { requirePublicUrl } from '../../config/public-url.js';
import { sendJson } from '../../transports/http-response.js';

import { brokerGrantTypes, buildBrokerAuthorizationServerMetadata } from './as-metadata.js';
import {
  clearFlowCookie,
  flowCookieMatches,
  isSameOriginPost,
  newBrowserBinding,
  renderConsentPage,
  renderErrorPage,
  sendHtml,
  setFlowCookie,
} from './consent.js';
import { allowedResourceOrigins, resourceOriginForRequest } from './invoke-origins.js';
import {
  buildLightdashAuthorizeUrl,
  exchangeLightdashAuthorizationCode,
} from './lightdash-token.js';
import { McpAccessTokenExpiredError, mintMcpAccessToken } from './mcp-access-token.js';
import {
  findInvalidParam,
  grantBrokerScope,
  isValidScopeSyntax,
  readOAuthParams,
} from './oauth-params.js';
import { authorizationRequestOf, InMemoryOAuthBrokerStore } from './pending-store.js';
import { verifyPkce } from './pkce.js';
import { isAllowedClientRedirectUri, redirectUriMatches } from './redirect-uri.js';
import {
  attachRefreshToken,
  cappedExpiryMs,
  DEFAULT_UPSTREAM_ACCESS_SECONDS,
  digestOfRefreshToken,
  handleRefreshTokenGrant,
  invalidGrant,
  revokeQuietly,
  unavailable,
  unsupportedGrantType,
  type TokenErrorResult,
} from './refresh-grant.js';
import { ignoreRefreshStoreError } from './refresh-store.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { OAuthClientPolicy } from '../../config/oauth-client-policy.js';
import type {
  AuthorizationRequest,
  IssuedAuthorizationCode,
  OAuthBrokerStore,
  PendingAuthorization,
} from './pending-store.js';
import type { RefreshStore } from './refresh-store.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

const INVALID_REQUEST = 'invalid_request';
const INVALID_CODE = 'Invalid or expired code';

const AS_BUSY = {
  error: 'temporarily_unavailable',
  error_description: 'Authorization server busy; retry later',
} as const;

/** RFC 7636 S256 challenge: BASE64URL(SHA-256(verifier)), always 43 characters. */
const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 §4.1 verifier: 43–128 unreserved characters. */
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_REGISTERED_REDIRECTS = 10;
const UPSTREAM_ERROR_ACCESS_DENIED = 'access_denied';

export interface OAuthBroker {
  handle: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>;
}

/** Everything a broker route needs. Built once per broker. */
interface BrokerContext {
  config: McpHttpConfig;
  store: OAuthBrokerStore;
  refreshStore: RefreshStore | undefined;
  policy: OAuthClientPolicy;
  /** RFC 8414 / RFC 9207 issuer (PUBLIC_URL). */
  issuer: string;
  issuerOrigin: string;
}

/** A client after broker policy resolution (RFC §7.1 `ResolvedClient`, minimal form). */
interface ResolvedClient {
  clientId: string;
  kind: 'dynamic' | 'managed';
  /** Operator-verified label; dynamic clients have none (self-declared names are untrusted). */
  verifiedName?: string;
  redirectUris: readonly string[];
  allowLoopbackPortVariation: boolean;
}

function cookieHeader(cookies: string[]): Record<string, string[]> {
  return cookies.length > 0 ? { 'Set-Cookie': cookies } : {};
}

/** 302 that never sends this page's URL on to Lightdash or the client as a Referer. */
function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  res
    .writeHead(302, {
      Location: location,
      'Referrer-Policy': 'no-referrer',
      ...cookieHeader(cookies),
    })
    .end();
}

function readQuery(req: IncomingMessage): URLSearchParams {
  const url = new URL(req.url ?? '/', 'http://broker.invalid');
  return url.searchParams;
}

function canonicalProfileResource(resource: string): string | undefined {
  try {
    const url = new URL(resource);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      resource.includes('#') ||
      resource.includes('?')
    ) {
      return undefined;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function allowedMcpResource(config: McpHttpConfig, resource: string): string | undefined {
  const canonical = canonicalProfileResource(resource);
  if (canonical === undefined) {
    return undefined;
  }
  const profilePaths = listEnabledProfilePaths(config.enabledProfiles);
  const origins = allowedResourceOrigins(
    requirePublicUrl(config, 'OAuth resource validation'),
    config.invokeOrigins,
  );
  const allowed = origins.some((origin) =>
    profilePaths.some((profilePath) => canonical === `${origin}${profilePath}`),
  );
  return allowed ? canonical : undefined;
}

function findManagedClient(
  policy: OAuthClientPolicy,
  clientId: string,
): OAuthClientPolicy['managedClients'][number] | undefined {
  return policy.managedClients.find((client) => client.clientId === clientId);
}

/** Whether policy admits this client id at all: managed, or dynamic while DCR is on. */
function clientAdmittedByPolicy(policy: OAuthClientPolicy, clientId: string): boolean {
  return policy.dynamicRegistration || findManagedClient(policy, clientId) !== undefined;
}

/**
 * Resolves a client id under the current policy. Managed clients come from operator
 * config. Dynamic clients resolve only while dynamic registration is enabled.
 */
async function resolveClient(
  ctx: BrokerContext,
  clientId: string,
): Promise<ResolvedClient | undefined> {
  const managed = findManagedClient(ctx.policy, clientId);
  if (managed) {
    return {
      clientId,
      kind: 'managed',
      verifiedName: managed.clientName,
      redirectUris: managed.redirectUris,
      allowLoopbackPortVariation: true,
    };
  }
  if (!clientAdmittedByPolicy(ctx.policy, clientId)) return undefined;
  const registered = await ctx.store.getClient(clientId);
  if (!registered) return undefined;
  return {
    clientId,
    kind: 'dynamic',
    redirectUris: [...registered.redirectUris],
    allowLoopbackPortVariation: false,
  };
}

function clientAllowsRedirect(client: ResolvedClient, redirectUri: string): boolean {
  if (!isAllowedClientRedirectUri(redirectUri)) return false;
  return client.redirectUris.some((registered) =>
    redirectUriMatches(registered, redirectUri, {
      allowLoopbackPortVariation: client.allowLoopbackPortVariation,
    }),
  );
}

type ParamFail = TokenErrorResult & { ok: false };
type AuthorizeParsed = { ok: true; client: ResolvedClient; request: AuthorizationRequest };

/** A 400 OAuth error before any state is touched. */
function oauthError(error: string, description: string): ParamFail {
  return { ok: false, status: 400, body: { error, error_description: description } };
}

async function parseClientAndRedirect(
  ctx: BrokerContext,
  query: URLSearchParams,
): Promise<ParamFail | { ok: true; client: ResolvedClient; redirectUri: string }> {
  const clientId = query.get('client_id');
  if (!clientId) {
    return oauthError(INVALID_REQUEST, 'client_id is required');
  }
  const client = await resolveClient(ctx, clientId);
  if (!client) {
    return oauthError('invalid_client', 'Unknown client_id');
  }
  const redirectUri = query.get('redirect_uri');
  if (!redirectUri || !clientAllowsRedirect(client, redirectUri)) {
    return oauthError(
      INVALID_REQUEST,
      'redirect_uri is required and must be registered for this client_id',
    );
  }
  return { ok: true, client, redirectUri };
}

/**
 * Validates an authorization request. Errors are returned as JSON and never redirected:
 * before the redirect URI is proven, redirecting would be an open redirect, and after it
 * the broker still prefers a visible error to a silent bounce.
 */
async function parseAuthorizeRequest(
  ctx: BrokerContext,
  query: URLSearchParams,
): Promise<AuthorizeParsed | ParamFail> {
  const invalid = findInvalidParam(query);
  if (invalid !== undefined) {
    return oauthError(INVALID_REQUEST, `Parameter ${invalid} is repeated or too long`);
  }
  if (query.get('response_type') !== 'code') {
    return oauthError('unsupported_response_type', 'Only response_type=code is supported');
  }

  const registered = await parseClientAndRedirect(ctx, query);
  if (!registered.ok) return registered;
  const flow = parseFlowParams(ctx, query);
  if (!flow.ok) return flow;

  return {
    ok: true,
    client: registered.client,
    request: {
      clientId: registered.client.clientId,
      redirectUri: registered.redirectUri,
      clientState: query.get('state') ?? undefined,
      codeChallenge: flow.codeChallenge,
      codeChallengeMethod: 'S256',
      resource: flow.resource,
      scope: grantBrokerScope(flow.scope, ctx.config.scopesSupported),
    },
  };
}

/** PKCE challenge, single MCP resource and scope syntax of an authorization request. */
function parseFlowParams(
  ctx: BrokerContext,
  query: URLSearchParams,
): ParamFail | { ok: true; codeChallenge: string; resource: string; scope: string | undefined } {
  const codeChallenge = query.get('code_challenge') ?? '';
  const method = query.get('code_challenge_method') ?? 'S256';
  if (method !== 'S256' || !S256_CHALLENGE_RE.test(codeChallenge)) {
    return oauthError(
      INVALID_REQUEST,
      'code_challenge with code_challenge_method=S256 is required',
    );
  }

  const resources = query.getAll('resource');
  if (resources.length !== 1 || resources[0]!.length === 0) {
    return oauthError(INVALID_REQUEST, 'Exactly one MCP resource parameter is required');
  }
  const target = parseResourceAndScope(ctx, resources[0]!, query.get('scope') ?? undefined);
  if (!target.ok) return target;
  return { ok: true, codeChallenge, resource: target.resource, scope: target.scope };
}

/** Shared by authorize and refresh: an enabled profile resource and well-formed scope. */
function parseResourceAndScope(
  ctx: BrokerContext,
  resource: string,
  scope: string | undefined,
): ParamFail | { ok: true; resource: string; scope: string | undefined } {
  const canonical = allowedMcpResource(ctx.config, resource);
  if (canonical === undefined) {
    return oauthError('invalid_target', 'resource must identify an enabled MCP profile endpoint');
  }
  if (scope !== undefined && !isValidScopeSyntax(scope)) {
    return oauthError('invalid_scope', 'scope is malformed');
  }
  return { ok: true, resource: canonical, scope };
}

/** Creates the approved pending record, binds it to this browser and redirects upstream. */
async function startUpstreamAuthorization(
  ctx: BrokerContext,
  res: ServerResponse,
  request: AuthorizationRequest,
  extraCookies: string[] = [],
): Promise<void> {
  const binding = newBrowserBinding();
  const pending = await ctx.store.createPending({
    ...request,
    browserBindingDigest: binding.digest,
  });
  if (!pending) {
    sendJson(res, 503, { ...AS_BUSY });
    return;
  }
  // The MCP resource/scope belong to the client→broker leg. Do not forward them
  // to Lightdash, whose OAuth client and protected resource are distinct.
  redirect(res, buildLightdashAuthorizeUrl(ctx.config, { state: pending.brokerState }), [
    ...extraCookies,
    setFlowCookie('auth', pending.brokerState, binding.value),
  ]);
}

async function handleAuthorizeGet(
  ctx: BrokerContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const parsed = await parseAuthorizeRequest(ctx, readQuery(req));
  if (!parsed.ok) {
    sendJson(res, parsed.status, parsed.body);
    return;
  }

  if (ctx.policy.consent === 'skip') {
    await startUpstreamAuthorization(ctx, res, parsed.request);
    return;
  }

  const binding = newBrowserBinding();
  const consent = await ctx.store.createConsent({
    ...parsed.request,
    cookieDigest: binding.digest,
  });
  if (!consent) {
    sendJson(res, 503, { ...AS_BUSY });
    return;
  }
  const refresh = ctx.config.oauthRefresh;
  sendHtml(
    res,
    200,
    (nonce) =>
      renderConsentPage(
        {
          consentId: consent.consentId,
          formAction: `${ctx.issuer}${OAUTH_AUTHORIZE_PATH}`,
          client: { clientId: parsed.client.clientId, verifiedName: parsed.client.verifiedName },
          redirectUri: consent.redirectUri,
          lightdashUrl: ctx.config.lightdashUrl,
          resource: consent.resource,
          scope: consent.scope,
          maxSessionSeconds: refresh?.maxSessionSeconds,
        },
        nonce,
      ),
    {
      'Set-Cookie': setFlowCookie('consent', consent.consentId, binding.value),
      // Lets the page's own form POST carry its real Origin (see isSameOriginPost).
      'Referrer-Policy': 'same-origin',
    },
  );
}

function sendBrowserError(
  res: ServerResponse,
  status: number,
  message: string,
  cookies: string[] = [],
): void {
  sendHtml(res, status, (nonce) => renderErrorPage(message, nonce), cookieHeader(cookies));
}

/** Approve/deny POST from the consent page. */
async function handleAuthorizePost(
  ctx: BrokerContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (ctx.policy.consent === 'skip') {
    res.writeHead(405, { Allow: 'GET' }).end();
    return;
  }
  if (!isSameOriginPost(req, ctx.issuerOrigin)) {
    sendBrowserError(res, 403, 'This approval did not come from this server’s consent page.');
    return;
  }
  const params = await readOAuthParams(req, res, ctx.config.maxBodyBytes);
  if (!params) return;
  const consentId = params.get('consent_id');
  const decision = params.get('decision');
  if (!consentId || (decision !== 'approve' && decision !== 'deny')) {
    sendBrowserError(res, 400, 'The approval request was incomplete.');
    return;
  }

  const taken = await ctx.store.takeConsent(consentId, (consent) =>
    flowCookieMatches(req, 'consent', consent.consentId, consent.cookieDigest),
  );
  if (taken.status === 'missing') {
    sendBrowserError(res, 400, 'This approval page expired or was already used.');
    return;
  }
  if (taken.status === 'rejected') {
    sendBrowserError(res, 400, 'Approve the request in the same browser that opened it.');
    return;
  }

  const consent = taken.value;
  const clearConsent = clearFlowCookie('consent', consent.consentId);
  // Policy may have changed while the page was open (client removed, DCR turned off):
  // neither approval nor denial may then redirect to that client.
  const client = await resolveClient(ctx, consent.clientId);
  if (!client || !clientAllowsRedirect(client, consent.redirectUri)) {
    sendBrowserError(res, 400, 'This application is no longer allowed.', [clearConsent]);
    return;
  }
  if (decision === 'deny') {
    redirectToClient(ctx, res, consent, { error: UPSTREAM_ERROR_ACCESS_DENIED }, [clearConsent]);
    return;
  }

  await startUpstreamAuthorization(ctx, res, authorizationRequestOf(consent), [clearConsent]);
}

/**
 * Redirects to the flow's already-validated client redirect URI with the client `state` and
 * RFC 9207 `iss`.
 */
function redirectToClient(
  ctx: BrokerContext,
  res: ServerResponse,
  flow: { redirectUri: string; clientState?: string },
  params: { code: string } | { error: string },
  cookies: string[],
): void {
  const target = new URL(flow.redirectUri);
  for (const [key, value] of Object.entries({
    ...params,
    state: flow.clientState,
    iss: ctx.issuer,
  })) {
    if (value !== undefined) {
      target.searchParams.set(key, value);
    }
  }
  redirect(res, target.toString(), cookies);
}

async function handleCallback(
  ctx: BrokerContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' }).end();
    return;
  }

  const query = readQuery(req);
  const brokerState = query.get('state');
  if (!brokerState || findInvalidParam(query) !== undefined) {
    sendBrowserError(res, 400, 'The sign-in response from Lightdash was malformed.');
    return;
  }

  // Check the browser binding before consuming: a callback from another browser (or a
  // forged one) must not burn the legitimate user's pending authorization.
  const taken = await ctx.store.takePending(brokerState, (pending) =>
    flowCookieMatches(req, 'auth', pending.brokerState, pending.browserBindingDigest),
  );
  if (taken.status === 'missing') {
    sendBrowserError(res, 400, 'This sign-in expired or was already completed.');
    return;
  }
  if (taken.status === 'rejected') {
    sendBrowserError(res, 400, 'Finish signing in in the same browser that started it.');
    return;
  }
  const pending = taken.value;
  const cookies = [clearFlowCookie('auth', pending.brokerState)];

  const upstreamError = query.get('error');
  if (upstreamError) {
    // Never forward upstream error descriptions; map to a fixed code.
    const error =
      upstreamError === UPSTREAM_ERROR_ACCESS_DENIED
        ? UPSTREAM_ERROR_ACCESS_DENIED
        : 'server_error';
    redirectToClient(ctx, res, pending, { error }, cookies);
    return;
  }

  const code = query.get('code');
  const outcome = code ? await exchangeUpstreamCode(ctx, pending, code) : { error: 'server_error' };
  redirectToClient(ctx, res, pending, outcome, cookies);
}

/** Exchanges the upstream code once (never retried) for a broker authorization code. */
async function exchangeUpstreamCode(
  ctx: BrokerContext,
  pending: PendingAuthorization,
  code: string,
): Promise<{ code: string } | { error: string }> {
  const exchangeStartedAt = Date.now();
  try {
    const tokens = await exchangeLightdashAuthorizationCode(ctx.config, code);
    // The downstream credential remains server-side. The later MCP token endpoint
    // wraps it in an authenticated-encrypted, resource-bound broker token.
    // A Lightdash refresh token is carried only until that exchange when refresh
    // is enabled (ADR-0037). It is never placed on the client redirect.
    const issued = await ctx.store.issueCode(pending, {
      accessToken: tokens.access_token,
      expiresIn: tokens.expires_in,
      tokenType: tokens.token_type,
      upstreamExpiresAtMs:
        exchangeStartedAt + (tokens.expires_in ?? DEFAULT_UPSTREAM_ACCESS_SECONDS) * 1000,
      ...(ctx.config.oauthRefresh && tokens.refresh_token
        ? { lightdashRefreshToken: tokens.refresh_token }
        : {}),
    });
    return issued ? { code: issued.code } : { error: AS_BUSY.error };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    console.error(`OAuth broker callback token exchange failed: ${message}`);
    return { error: 'server_error' };
  }
}

type TokenGrantRequest = {
  code: string;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
  resource: string;
};

function parseTokenGrantRequest(
  params: URLSearchParams,
  refreshEnabled: boolean,
): TokenErrorResult | TokenGrantRequest {
  if (params.get('grant_type') !== 'authorization_code') {
    return unsupportedGrantType(refreshEnabled);
  }

  const code = params.get('code');
  const redirectUri = params.get('redirect_uri');
  const clientId = params.get('client_id');
  const codeVerifier = params.get('code_verifier');
  const resource = canonicalProfileResource(params.get('resource') ?? '');

  if (!code || !redirectUri || !clientId || !codeVerifier || !resource) {
    return {
      status: 400,
      body: {
        error: INVALID_REQUEST,
        error_description:
          'code, redirect_uri, client_id, code_verifier, and exactly one resource are required',
      },
    };
  }
  if (!CODE_VERIFIER_RE.test(codeVerifier)) {
    return invalidGrant(INVALID_CODE);
  }

  return { code, redirectUri, clientId, codeVerifier, resource };
}

function invalidClient(): TokenErrorResult {
  return {
    status: 401,
    body: { error: 'invalid_client', error_description: 'Unknown or disallowed client_id' },
  };
}

async function validateTokenGrant(
  ctx: BrokerContext,
  params: URLSearchParams,
): Promise<TokenErrorResult | { issued: IssuedAuthorizationCode; familyId?: string }> {
  const request = parseTokenGrantRequest(params, Boolean(ctx.config.oauthRefresh));
  if ('status' in request) return request;

  if (!(await resolveClient(ctx, request.clientId))) return invalidClient();

  // Validate before consuming: a bad verifier, redirect, client or resource does not burn
  // the code, and nothing is ever restored after a consume (RFC §8).
  const familyId =
    ctx.refreshStore && ctx.config.oauthRefresh?.kind !== 'sealed' ? randomUUID() : undefined;
  const taken = await ctx.store.takeCode(
    request.code,
    (candidate) =>
      candidate.redirectUri === request.redirectUri &&
      candidate.clientId === request.clientId &&
      candidate.resource === request.resource &&
      verifyPkce(request.codeVerifier, candidate.codeChallenge, candidate.codeChallengeMethod),
    familyId,
  );
  if (taken.status === 'replayed') {
    // RFC 6749 §4.1.2: revoke what the code produced when possible. Broker access tokens
    // are stateless and stay valid until expiry; a persistent refresh family is revoked.
    console.warn('OAuth authorization code replay detected');
    if (taken.familyId !== undefined && ctx.refreshStore) {
      await revokeQuietly(ctx.refreshStore, taken.familyId);
    }
    return invalidGrant(INVALID_CODE);
  }
  // Missing and mismatched codes get the same answer so a caller learns nothing new.
  if (taken.status !== 'ok') return invalidGrant(INVALID_CODE);
  return { issued: taken.value, familyId };
}

async function handleToken(
  ctx: BrokerContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }

  const params = await readOAuthParams(req, res, ctx.config.maxBodyBytes);
  if (!params) return;

  if (params.get('grant_type') === 'refresh_token') {
    await handleRefreshGrant(ctx, res, params);
    return;
  }

  const grant = await validateTokenGrant(ctx, params);
  if ('status' in grant) {
    sendJson(res, grant.status, grant.body);
    return;
  }

  await sendAuthorizationCodeToken(ctx, res, grant.issued, grant.familyId);
}

async function sendAuthorizationCodeToken(
  ctx: BrokerContext,
  res: ServerResponse,
  issued: IssuedAuthorizationCode,
  familyId: string | undefined,
): Promise<void> {
  const { config, refreshStore } = ctx;
  const nowMs = Date.now();
  const upstreamEndMs =
    issued.upstreamExpiresAtMs ??
    issued.createdAt + (issued.expiresIn ?? DEFAULT_UPSTREAM_ACCESS_SECONDS) * 1000;
  const expiresAtMs = config.oauthRefresh
    ? cappedExpiryMs(nowMs, nowMs, config.oauthRefresh, (upstreamEndMs - nowMs) / 1000)
    : upstreamEndMs;
  const attached = config.oauthRefresh
    ? await attachRefreshToken({ config, refreshStore, issued, nowMs, familyId })
    : { ok: true as const };
  if (!attached.ok) {
    // The code stays consumed. A replay that raced the store write revoked the family
    // first (its tombstone refused the write): that is invalid_grant, not an outage.
    const failed =
      attached.reason === 'revoked'
        ? invalidGrant(INVALID_CODE)
        : unavailable('Refresh store is unavailable');
    sendJson(res, failed.status, failed.body);
    return;
  }

  await sendMintedAccessToken({
    res,
    config,
    refreshStore,
    issued,
    expiresAtMs,
    refreshToken: attached.refreshToken,
  });
}

async function sendMintedAccessToken(input: {
  res: ServerResponse;
  config: McpHttpConfig;
  refreshStore: RefreshStore | undefined;
  issued: IssuedAuthorizationCode;
  expiresAtMs: number;
  refreshToken: string | undefined;
}): Promise<void> {
  try {
    const minted = mintMcpAccessToken(input.config, {
      lightdashAccessToken: input.issued.accessToken,
      clientId: input.issued.clientId,
      resource: input.issued.resource,
      scope: input.issued.scope,
      expiresAtMs: input.expiresAtMs,
    });
    sendJson(input.res, 200, {
      access_token: minted.accessToken,
      token_type: 'Bearer',
      expires_in: minted.expiresIn,
      ...(input.refreshToken ? { refresh_token: input.refreshToken } : {}),
      ...(input.issued.scope ? { scope: input.issued.scope } : {}),
    });
  } catch (error) {
    if (!(error instanceof McpAccessTokenExpiredError)) throw error;
    if (input.refreshToken && input.refreshStore) {
      const digest = digestOfRefreshToken(input.refreshToken);
      if (digest) await ignoreRefreshStoreError(input.refreshStore.delete(digest));
    }
    const expired = invalidGrant(
      'Upstream Lightdash credential expired before broker token issuance',
    );
    sendJson(input.res, expired.status, expired.body);
  }
}

/** Parses and validates a refresh request before any grant state is touched (RFC §5.1). */
async function parseRefreshRequest(
  ctx: BrokerContext,
  params: URLSearchParams,
): Promise<
  TokenErrorResult | { refreshToken: string; clientId: string; resource: string; scope?: string }
> {
  const refreshToken = params.get('refresh_token');
  const clientId = params.get('client_id');
  const resource = params.get('resource');
  if (!refreshToken || !clientId || !resource) {
    return oauthError(
      INVALID_REQUEST,
      'refresh_token, client_id, and exactly one resource are required',
    );
  }
  const target = parseResourceAndScope(ctx, resource, params.get('scope') ?? undefined);
  if (!target.ok) return target;
  // A removed managed client, or any dynamic client once registration is disabled, can no
  // longer renew. Dynamic registration expiry is not enforced here yet: registrations live
  // 24h while refresh sessions are longer (aligned in the grant v2 work, RFC §9.1).
  if (!clientAdmittedByPolicy(ctx.policy, clientId)) return invalidClient();
  return { refreshToken, clientId, resource: target.resource, scope: target.scope };
}

async function handleRefreshGrant(
  ctx: BrokerContext,
  res: ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  const { config, refreshStore } = ctx;
  if (!config.oauthRefresh || (config.oauthRefresh.kind !== 'sealed' && !refreshStore)) {
    const unsupported = unsupportedGrantType();
    sendJson(res, unsupported.status, unsupported.body);
    return;
  }

  const request = await parseRefreshRequest(ctx, params);
  if ('status' in request) {
    sendJson(res, request.status, request.body);
    return;
  }

  const result = await handleRefreshTokenGrant({ config, refreshStore, ...request });
  sendJson(res, result.status, result.body);
}

async function handleRegister(
  ctx: BrokerContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!ctx.policy.dynamicRegistration) {
    sendJson(res, 404, { error: 'not_found' });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }

  const params = await readOAuthParams(req, res, ctx.config.maxBodyBytes);
  if (!params) return;

  // Public MCP client DCR; confidential Lightdash credentials stay server-side.
  // JSON bodies expand array redirect_uris; form bodies use repeated keys.
  const redirectUris = [...new Set(params.getAll('redirect_uris'))];
  if (redirectUris.length === 0 || redirectUris.length > MAX_REGISTERED_REDIRECTS) {
    sendJson(res, 400, {
      error: 'invalid_client_metadata',
      error_description: `redirect_uris must list 1 to ${MAX_REGISTERED_REDIRECTS} URIs`,
    });
    return;
  }

  for (const uri of redirectUris) {
    if (!isAllowedClientRedirectUri(uri)) {
      sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description:
          'Each redirect_uri must be https, localhost http, or a non-dangerous custom scheme',
      });
      return;
    }
  }

  const registered = await ctx.store.registerClient(redirectUris);
  if (!registered) {
    sendJson(res, 503, { ...AS_BUSY });
    return;
  }

  sendJson(res, 201, {
    client_id: registered.clientId,
    client_id_issued_at: Math.floor(registered.createdAt / 1000),
    redirect_uris: [...registered.redirectUris],
    grant_types: brokerGrantTypes(ctx.config),
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    client_name: params.get('client_name') ?? 'MCP Client',
  });
}

function handleAsMetadata(ctx: BrokerContext, req: IncomingMessage, res: ServerResponse): void {
  sendJson(
    res,
    200,
    buildBrokerAuthorizationServerMetadata(
      ctx.config,
      resourceOriginForRequest(req, ctx.config.invokeOrigins, ctx.issuer),
    ),
  );
}

const BROKER_PATHS: ReadonlySet<string> = new Set([
  OAUTH_AUTHORIZATION_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CALLBACK_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REGISTER_PATH,
]);

/** True for co-located OAuth AS / broker paths (CORS may reflect any Origin). */
export function isOAuthBrokerPath(path: string): boolean {
  return BROKER_PATHS.has(path);
}

/**
 * Creates the OAuth broker request handler for co-located AS façade routes.
 * Consent challenges, pending authorizations and codes are process-local, so `/oauth/*`
 * still needs sticky routing or one replica. Client registrations follow the OAuth
 * store when it is on, or live inside `client_id` when refresh is sealed.
 * Issued MCP access tokens are self-contained.
 */
export function createOAuthBroker(
  config: McpHttpConfig,
  store: OAuthBrokerStore = new InMemoryOAuthBrokerStore(),
  refreshStore?: RefreshStore,
): OAuthBroker {
  if (config.oauthRefresh && config.oauthRefresh.kind !== 'sealed' && !refreshStore) {
    throw new Error('OAuth refresh is configured but no refresh store was opened');
  }
  const issuer = requirePublicUrl(config, 'OAuth issuer');
  const ctx: BrokerContext = {
    config,
    store,
    refreshStore,
    policy: oauthClientPolicyOf(config),
    issuer,
    issuerOrigin: new URL(issuer).origin,
  };
  return {
    async handle(req, res, path): Promise<boolean> {
      if (!isOAuthBrokerPath(path)) {
        return false;
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, { Allow: 'GET, POST, OPTIONS' }).end();
        return true;
      }

      if (path === OAUTH_AUTHORIZATION_SERVER_METADATA_PATH && req.method === 'GET') {
        handleAsMetadata(ctx, req, res);
        return true;
      }

      // Every other broker response carries codes, tokens, cookies or per-flow pages.
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');

      if (path === OAUTH_AUTHORIZE_PATH) {
        if (req.method === 'GET') await handleAuthorizeGet(ctx, req, res);
        else if (req.method === 'POST') await handleAuthorizePost(ctx, req, res);
        else res.writeHead(405, { Allow: 'GET, POST' }).end();
        return true;
      }

      if (path === OAUTH_CALLBACK_PATH) {
        await handleCallback(ctx, req, res);
        return true;
      }

      if (path === OAUTH_TOKEN_PATH) {
        await handleToken(ctx, req, res);
        return true;
      }

      if (path === OAUTH_REGISTER_PATH) {
        await handleRegister(ctx, req, res);
        return true;
      }

      return false;
    },
  };
}
