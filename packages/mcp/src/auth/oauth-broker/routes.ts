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
import { protectedResourceUri } from '../resource-server/oauth-protected-resource.js';

import {
  BROKER_GRANT_TYPES,
  brokerGrantTypes,
  buildBrokerAuthorizationServerMetadata,
} from './as-metadata.js';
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
import {
  buildLightdashAuthorizeUrl,
  exchangeLightdashAuthorizationCode,
} from './lightdash-token.js';
import { McpAccessTokenExpiredError, mintMcpAccessToken } from './mcp-access-token.js';
import { findInvalidParam, readJsonObject, readOAuthParams } from './oauth-params.js';
import { authorizationRequestOf, InMemoryOAuthBrokerStore } from './pending-store.js';
import { verifyPkce } from './pkce.js';
import { isAllowedClientRedirectUri, redirectUriMatches } from './redirect-uri.js';
import {
  attachRefreshToken,
  cappedExpiryMs,
  DEFAULT_UPSTREAM_ACCESS_SECONDS,
  handleRefreshTokenGrant,
  invalidGrant,
  unavailable,
  unsupportedGrantType,
  type TokenErrorResult,
} from './refresh-grant.js';
import { sessionEndMs } from './refresh-store.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { OAuthClientPolicy } from '../../config/oauth-client-policy.js';
import type { AuthorizationServerMetadata } from './as-metadata.js';
import type {
  AuthorizationRequest,
  IssuedAuthorizationCode,
  OAuthBrokerStore,
  PendingAuthorization,
} from './pending-store.js';
import type { OAuthClientKind } from './refresh-grant-state.js';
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
  /** RFC 8414 metadata; it does not depend on the request (one canonical issuer). */
  asMetadata: AuthorizationServerMetadata;
}

/** A client after broker policy resolution (RFC §7.1 `ResolvedClient`, minimal form). */
interface ResolvedClient {
  clientId: string;
  kind: 'dynamic' | 'managed';
  /** Operator-configured label. It names a registration, not an authenticated app. */
  registeredName?: string;
  redirectUris: readonly string[];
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
  const allowed = profilePaths.some(
    (profilePath) => canonical === protectedResourceUri(config, profilePath),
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
/** Whether a client admitted as `kind` may still be used under the current policy. */
function clientKindAdmitted(
  policy: OAuthClientPolicy,
  kind: OAuthClientKind,
  clientId: string,
): boolean {
  return kind === 'managed'
    ? findManagedClient(policy, clientId) !== undefined
    : policy.dynamicRegistration;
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
      registeredName: managed.clientName,
      redirectUris: managed.redirectUris,
    };
  }
  if (!ctx.policy.dynamicRegistration) return undefined;
  const registered = await ctx.store.getClient(clientId);
  if (!registered) return undefined;
  return {
    clientId,
    kind: 'dynamic',
    redirectUris: [...registered.redirectUris],
  };
}

function clientAllowsRedirect(client: ResolvedClient, redirectUri: string): boolean {
  if (!isAllowedClientRedirectUri(redirectUri)) return false;
  return client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri));
}

/** A 400 OAuth error before any state is touched. */
type ParamFail = TokenErrorResult & { ok: false };
/**
 * An authorization request error. `redirect` is set once the client and its redirect URI
 * are proven, so the error goes back to the client (RFC 6749 §4.1.2.1).
 */
type AuthorizeFail = ParamFail & { redirect?: { redirectUri: string; clientState?: string } };
type AuthorizeParsed = { ok: true; client: ResolvedClient; request: AuthorizationRequest };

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
 * Validates an authorization request. Until the client and redirect URI are proven, errors
 * are local JSON (redirecting would be an open redirect). After that, errors are redirected
 * to the client with `state` and `iss` (RFC 6749 §4.1.2.1, RFC 9207).
 */
async function parseAuthorizeRequest(
  ctx: BrokerContext,
  query: URLSearchParams,
): Promise<AuthorizeFail | AuthorizeParsed> {
  const invalid = findInvalidParam(query);
  if (invalid !== undefined) {
    return oauthError(INVALID_REQUEST, `Parameter ${invalid} is repeated or too long`);
  }
  const registered = await parseClientAndRedirect(ctx, query);
  if (!registered.ok) return registered;
  const clientState = query.get('state') ?? undefined;
  const flow =
    query.get('response_type') === 'code'
      ? parseFlowParams(ctx, query)
      : oauthError('unsupported_response_type', 'Only response_type=code is supported');
  if (!flow.ok) {
    return { ...flow, redirect: { redirectUri: registered.redirectUri, clientState } };
  }

  return {
    ok: true,
    client: registered.client,
    request: {
      clientId: registered.client.clientId,
      redirectUri: registered.redirectUri,
      clientState,
      codeChallenge: flow.codeChallenge,
      codeChallengeMethod: 'S256',
      resource: flow.resource,
    },
  };
}

/** PKCE challenge, single MCP resource and no scope of an authorization request. */
function parseFlowParams(
  ctx: BrokerContext,
  query: URLSearchParams,
): ParamFail | { ok: true; codeChallenge: string; resource: string } {
  const codeChallenge = query.get('code_challenge') ?? '';
  // RFC 7636 §4.3: an omitted method means `plain`, which is refused.
  const method = query.get('code_challenge_method');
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
  const target = parseResource(ctx, resources[0]!);
  if (!target.ok) return target;
  const scope = refuseScope(query);
  if (scope) return scope;
  return { ok: true, codeChallenge, resource: target.resource };
}

/**
 * The broker grants no OAuth scopes: authorization is the MCP profile plus Lightdash RBAC.
 * A non-empty `scope` is refused rather than silently ignored (RFC 6749 §3.3).
 */
function refuseScope(params: URLSearchParams): ParamFail | undefined {
  if (!params.get('scope')) return undefined;
  return oauthError(
    'invalid_scope',
    'This server grants no OAuth scopes; omit the scope parameter',
  );
}

/** Shared by authorize and refresh: the resource must be an enabled profile endpoint. */
function parseResource(
  ctx: BrokerContext,
  resource: string,
): ParamFail | { ok: true; resource: string } {
  const canonical = allowedMcpResource(ctx.config, resource);
  if (canonical === undefined) {
    return oauthError('invalid_target', 'resource must identify an enabled MCP profile endpoint');
  }
  return { ok: true, resource: canonical };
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
  // The MCP resource and PKCE belong to the client→broker leg; Lightdash gets the
  // broker's own state and PKCE challenge.
  const upstream = buildLightdashAuthorizeUrl(ctx.config, {
    state: pending.brokerState,
    codeVerifier: pending.upstreamCodeVerifier,
  });
  redirect(res, upstream, [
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
    if (parsed.redirect) {
      redirectToClient(ctx, res, parsed.redirect, parsed.body, []);
    } else {
      sendJson(res, parsed.status, parsed.body);
    }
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
          client: {
            clientId: parsed.client.clientId,
            registeredName: parsed.client.registeredName,
          },
          redirectUri: consent.redirectUri,
          lightdashUrl: ctx.config.lightdashUrl,
          resource: consent.resource,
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
  params: { code: string } | { error: string; error_description?: string },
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
    const tokens = await exchangeLightdashAuthorizationCode(
      ctx.config,
      code,
      pending.upstreamCodeVerifier,
    );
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
): Promise<IssuedAuthorizationCode | TokenErrorResult> {
  const request = parseTokenGrantRequest(params, Boolean(ctx.config.oauthRefresh));
  if ('status' in request) return request;

  if (!(await resolveClient(ctx, request.clientId))) return invalidClient();

  // Validate before consuming: a bad verifier, redirect, client or resource does not burn
  // the code, and nothing is ever restored after a consume (RFC §8).
  const taken = await ctx.store.takeCode(
    request.code,
    (candidate) =>
      candidate.redirectUri === request.redirectUri &&
      candidate.clientId === request.clientId &&
      candidate.resource === request.resource &&
      verifyPkce(request.codeVerifier, candidate.codeChallenge, candidate.codeChallengeMethod),
  );
  // Missing, replayed and mismatched codes get the same answer.
  if (taken.status !== 'ok') return invalidGrant(INVALID_CODE);
  return taken.value;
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

  await sendAuthorizationCodeToken(ctx, res, grant);
}

async function sendAuthorizationCodeToken(
  ctx: BrokerContext,
  res: ServerResponse,
  issued: IssuedAuthorizationCode,
): Promise<void> {
  const { config, refreshStore } = ctx;
  const nowMs = Date.now();
  const upstreamEndMs =
    issued.upstreamExpiresAtMs ??
    issued.createdAt + (issued.expiresIn ?? DEFAULT_UPSTREAM_ACCESS_SECONDS) * 1000;
  const expiresAtMs = config.oauthRefresh
    ? cappedExpiryMs(
        nowMs,
        sessionEndMs(nowMs, config.oauthRefresh.maxSessionSeconds),
        config.oauthRefresh,
        (upstreamEndMs - nowMs) / 1000,
      )
    : upstreamEndMs;
  // Mint first: a token that cannot be issued must not leave a stored refresh grant behind.
  let minted: { accessToken: string; expiresIn: number };
  try {
    minted = mintMcpAccessToken(config, {
      lightdashAccessToken: issued.accessToken,
      clientId: issued.clientId,
      resource: issued.resource,
      expiresAtMs,
    });
  } catch (error) {
    if (!(error instanceof McpAccessTokenExpiredError)) throw error;
    const expired = invalidGrant(
      'Upstream Lightdash credential expired before broker token issuance',
    );
    sendJson(res, expired.status, expired.body);
    return;
  }

  const attached =
    config.oauthRefresh && refreshStore
      ? await attachRefreshToken({
          config,
          refreshStore,
          issued,
          clientKind: findManagedClient(ctx.policy, issued.clientId) ? 'managed' : 'dynamic',
          nowMs,
        })
      : { ok: true as const };
  if (!attached.ok) {
    // The code stays consumed.
    const failed = unavailable('Refresh store is unavailable');
    sendJson(res, failed.status, failed.body);
    return;
  }

  sendJson(res, 200, {
    access_token: minted.accessToken,
    token_type: 'Bearer',
    expires_in: minted.expiresIn,
    ...(attached.refreshToken ? { refresh_token: attached.refreshToken } : {}),
  });
}

/** Parses and validates a refresh request before any grant state is touched (RFC §5.1). */
async function parseRefreshRequest(
  ctx: BrokerContext,
  params: URLSearchParams,
): Promise<TokenErrorResult | { refreshToken: string; clientId: string; resource: string }> {
  const refreshToken = params.get('refresh_token');
  const clientId = params.get('client_id');
  const resource = params.get('resource');
  if (!refreshToken || !clientId || !resource) {
    return oauthError(
      INVALID_REQUEST,
      'refresh_token, client_id, and exactly one resource are required',
    );
  }
  const target = parseResource(ctx, resource);
  if (!target.ok) return target;
  const scope = refuseScope(params);
  if (scope) return scope;
  return { refreshToken, clientId, resource: target.resource };
}

async function handleRefreshGrant(
  ctx: BrokerContext,
  res: ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  const { config, refreshStore } = ctx;
  if (!config.oauthRefresh || !refreshStore) {
    const unsupported = unsupportedGrantType();
    sendJson(res, unsupported.status, unsupported.body);
    return;
  }

  const request = await parseRefreshRequest(ctx, params);
  if ('status' in request) {
    sendJson(res, request.status, request.body);
    return;
  }

  const result = await handleRefreshTokenGrant({
    config,
    refreshStore,
    ...request,
    clientAdmitted: (kind, clientId) => clientKindAdmitted(ctx.policy, kind, clientId),
  });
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

  const metadata = await readJsonObject(req, res, ctx.config.maxBodyBytes);
  if (!metadata) return;

  // Public MCP client DCR; confidential Lightdash credentials stay server-side.
  const parsed = parseRegistration(metadata);
  if (!parsed.ok) {
    sendJson(res, parsed.status, parsed.body);
    return;
  }

  const registered = await ctx.store.registerClient(parsed.redirectUris);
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
    client_name: typeof metadata.client_name === 'string' ? metadata.client_name : 'MCP Client',
  });
}

/** RFC 7591 registration checks: redirect URIs first, then the public-client contract. */
function parseRegistration(
  metadata: Record<string, unknown>,
): ParamFail | { ok: true; redirectUris: string[] } {
  const listed = metadata.redirect_uris;
  const redirectUris = Array.isArray(listed) ? [...new Set(listed)] : [];
  if (
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REGISTERED_REDIRECTS ||
    !redirectUris.every((uri): uri is string => typeof uri === 'string')
  ) {
    return oauthError(
      'invalid_client_metadata',
      `redirect_uris must list 1 to ${MAX_REGISTERED_REDIRECTS} URIs`,
    );
  }
  if (!redirectUris.every(isAllowedClientRedirectUri)) {
    return oauthError(
      'invalid_redirect_uri',
      'Each redirect_uri must be https, loopback http, or a reverse-domain private-use scheme',
    );
  }
  const misfit = unsupportedClientMetadata(metadata);
  return misfit ? oauthError('invalid_client_metadata', misfit) : { ok: true, redirectUris };
}

/**
 * Public-client DCR contract (RFC 7591). A field that is present must name something the
 * broker supports; an omitted field gets the broker's value. The response lists what the
 * server assigned (§3.2.1), e.g. no `refresh_token` grant when refresh is off.
 */
function unsupportedClientMetadata(metadata: Record<string, unknown>): string | undefined {
  const { token_endpoint_auth_method: authMethod, response_types, grant_types } = metadata;
  if (authMethod !== undefined && authMethod !== 'none') {
    return 'token_endpoint_auth_method must be none (public clients only)';
  }
  if (
    response_types !== undefined &&
    !(Array.isArray(response_types) && response_types.every((type) => type === 'code'))
  ) {
    return 'response_types must be ["code"]';
  }
  if (
    grant_types !== undefined &&
    !(Array.isArray(grant_types) && grant_types.every((type) => BROKER_GRANT_TYPES.includes(type)))
  ) {
    return `grant_types may list only ${BROKER_GRANT_TYPES.join(' and ')}`;
  }
  return undefined;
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
 * store when it is on.
 * Issued MCP access tokens are self-contained.
 */
export function createOAuthBroker(
  config: McpHttpConfig,
  store: OAuthBrokerStore = new InMemoryOAuthBrokerStore(),
  refreshStore?: RefreshStore,
): OAuthBroker {
  if (config.oauthRefresh && !refreshStore) {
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
    asMetadata: buildBrokerAuthorizationServerMetadata(config),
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
        sendJson(res, 200, ctx.asMetadata);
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
