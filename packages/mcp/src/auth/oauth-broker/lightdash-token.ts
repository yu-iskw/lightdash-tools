import { createHash } from 'node:crypto';

import { getOAuthCallbackUrl, type McpHttpConfig } from '../../config/load-mcp-config.js';
import {
  LIGHTDASH_OAUTH_AUTHORIZE_ENDPOINT,
  LIGHTDASH_OAUTH_TOKEN_ENDPOINT,
} from '../lightdash-oauth-upstream-contract.js';

export interface LightdashTokenResponse {
  access_token: string;
  token_type?: string;
  /** Validated positive lifetime in whole seconds, when upstream sent one. */
  expires_in?: number;
  refresh_token?: string;
}

/** Upstream bodies larger than this are treated as malformed and never parsed. */
export const LIGHTDASH_TOKEN_MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_UPSTREAM_TOKEN_LENGTH = 8 * 1024;
const MAX_EXPIRES_IN_SECONDS = 366 * 24 * 60 * 60;
const LIGHTDASH_TOKEN_TIMEOUT_MS = 30_000;
const OAUTH_ERROR_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Network error codes that prove the request never reached Lightdash: name
 * resolution, refused or unreachable connections, and connect-phase timeouts.
 * Anything else after `fetch` starts may have been processed upstream.
 */
const NOT_DISPATCHED_CODES: ReadonlySet<string> = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * What a failed upstream token call proves (RFC §5 outcome table).
 * - `not_dispatched`: Lightdash never received the request; retrying is safe.
 * - `rejected`: Lightdash answered with a definitive OAuth error (`invalid_grant`, 400, 401, …).
 * - `unknown`: Lightdash may have processed the request (timeout, reset, 429, 5xx, malformed 2xx).
 *   A refresh token sent in such a request must be treated as possibly consumed.
 */
export type LightdashTokenOutcome = 'not_dispatched' | 'rejected' | 'unknown';

export class LightdashTokenRequestError extends Error {
  readonly status: number;
  readonly outcome: LightdashTokenOutcome;

  constructor(status: number, message: string, outcome: LightdashTokenOutcome) {
    super(message);
    this.name = 'LightdashTokenRequestError';
    this.status = status;
    this.outcome = outcome;
  }
}

function invalidUpstreamToken(reason: string): LightdashTokenRequestError {
  return new LightdashTokenRequestError(
    502,
    `Lightdash token response was not a valid token (${reason})`,
    'unknown',
  );
}

function readBoundedString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_UPSTREAM_TOKEN_LENGTH) {
    throw invalidUpstreamToken(field);
  }
  return value;
}

function readExpiresIn(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  // RFC 6749 §5.1: a whole number of seconds. Fractions are malformed, not rounded.
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_EXPIRES_IN_SECONDS
  ) {
    throw invalidUpstreamToken('expires_in');
  }
  return value;
}

/** Validates an upstream token body. Throws an `unknown`-outcome error for anything malformed. */
export function parseLightdashTokenResponse(body: unknown): LightdashTokenResponse {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalidUpstreamToken('body');
  }
  const record = body as Record<string, unknown>;
  const accessToken = readBoundedString(record.access_token, 'access_token');
  if (accessToken === undefined) throw invalidUpstreamToken('access_token');
  const tokenType = record.token_type;
  if (
    tokenType !== undefined &&
    (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer')
  ) {
    throw invalidUpstreamToken('token_type');
  }
  return {
    access_token: accessToken,
    token_type: tokenType,
    expires_in: readExpiresIn(record.expires_in),
    refresh_token: readBoundedString(record.refresh_token, 'refresh_token'),
  };
}

/** First string `code` on the error or its `cause` chain (bounded: chains can be cyclic). */
function errorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof current !== 'object' || current === null) return undefined;
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

/** Maps a thrown `fetch` failure to what it proves about upstream processing. */
function classifyFetchFailure(error: unknown): LightdashTokenRequestError {
  const code = errorCode(error);
  if (code !== undefined && NOT_DISPATCHED_CODES.has(code)) {
    return new LightdashTokenRequestError(
      503,
      `Lightdash token endpoint unreachable (${code})`,
      'not_dispatched',
    );
  }
  const name = error instanceof Error ? error.name : 'Error';
  return new LightdashTokenRequestError(
    504,
    `Lightdash token request outcome unknown (${code ?? name})`,
    'unknown',
  );
}

/** Classifies any error raised by `exchangeLightdashAuthorizationCode` / `refreshLightdashAccessToken`. */
export function lightdashTokenOutcome(error: unknown): LightdashTokenOutcome | undefined {
  return error instanceof LightdashTokenRequestError ? error.outcome : undefined;
}

/** Exchanges an authorization code at Lightdash using the server-held confidential client. */
export async function exchangeLightdashAuthorizationCode(
  config: McpHttpConfig,
  code: string,
  codeVerifier: string,
): Promise<LightdashTokenResponse> {
  const credentials = requireClientCredentials(config);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    redirect_uri: getOAuthCallbackUrl(config),
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  });
  return postLightdashToken(config, body);
}

/**
 * Exchanges a Lightdash refresh token. The refresh token rotates on success.
 * Never retried automatically: a timeout does not prove Lightdash did not rotate it.
 */
export async function refreshLightdashAccessToken(
  config: McpHttpConfig,
  refreshToken: string,
): Promise<LightdashTokenResponse> {
  const credentials = requireClientCredentials(config);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  });
  return postLightdashToken(config, body);
}

function requireClientCredentials(config: McpHttpConfig): {
  clientId: string;
  clientSecret: string;
} {
  if (!config.oauthClientId || !config.oauthClientSecret) {
    throw new Error('OAuth client credentials are required for token exchange');
  }
  return {
    clientId: config.oauthClientId,
    clientSecret: config.oauthClientSecret.expose(),
  };
}

/** Reads at most `limit` bytes. Returns undefined (and cancels the stream) when the body is larger. */
async function readBoundedBody(response: Response, limit: number): Promise<string | undefined> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function rejectedOrUnknown(status: number): LightdashTokenOutcome {
  if (status === 408 || status === 429 || status >= 500) return 'unknown';
  return 'rejected';
}

async function postLightdashToken(
  config: McpHttpConfig,
  body: URLSearchParams,
): Promise<LightdashTokenResponse> {
  const tokenUrl = `${config.lightdashUrl}${LIGHTDASH_OAUTH_TOKEN_ENDPOINT}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (config.proxyAuthorization) {
    headers['Proxy-Authorization'] = config.proxyAuthorization.expose();
  }

  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: 'POST',
      headers,
      body,
      // A redirect would re-send the client secret and refresh token to another URL.
      redirect: 'error',
      signal: AbortSignal.timeout(LIGHTDASH_TOKEN_TIMEOUT_MS),
    });
  } catch (error) {
    throw classifyFetchFailure(error);
  }

  return parseLightdashTokenHttpResponse(response);
}

/** Reads and classifies a token endpoint response whose status line has arrived. */
async function parseLightdashTokenHttpResponse(
  response: Response,
): Promise<LightdashTokenResponse> {
  let text: string | undefined;
  try {
    text = await readBoundedBody(response, LIGHTDASH_TOKEN_MAX_RESPONSE_BYTES);
  } catch (error) {
    // The status line arrived, so Lightdash received the request.
    const name = error instanceof Error ? error.name : 'Error';
    throw new LightdashTokenRequestError(
      response.ok ? 502 : response.status,
      `Lightdash token response could not be read (${name})`,
      response.ok ? 'unknown' : rejectedOrUnknown(response.status),
    );
  }

  if (!response.ok) throw upstreamHttpError(response.status, text);

  if (text === undefined) throw invalidUpstreamToken('size');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw invalidUpstreamToken('json');
  }
  return parseLightdashTokenResponse(parsed);
}

function upstreamHttpError(status: number, text: string | undefined): LightdashTokenRequestError {
  const code = text === undefined ? undefined : readOAuthErrorCode(text);
  return new LightdashTokenRequestError(
    status,
    code
      ? `Lightdash token exchange failed (${status}: ${code})`
      : `Lightdash token exchange failed (${status})`,
    rejectedOrUnknown(status),
  );
}

function readOAuthErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === 'string' && OAUTH_ERROR_CODE_RE.test(parsed.error)) {
      return parsed.error;
    }
  } catch {
    // Non-JSON upstream error body; omit raw text from error logs.
  }
  return undefined;
}

/**
 * Builds the downstream Lightdash authorize URL for the server-held confidential client.
 *
 * Client PKCE, MCP scopes, and RFC 8707 `resource` are properties of the MCP client→broker
 * authorization leg and are not forwarded. The broker runs its own S256 PKCE on this leg
 * (RFC 9700 §2.1.1; Lightdash requires it for security-strict organizations) with a
 * per-flow verifier that never leaves the server.
 */
export function buildLightdashAuthorizeUrl(
  config: McpHttpConfig,
  params: {
    state: string;
    codeVerifier: string;
  },
): string {
  if (!config.oauthClientId) {
    throw new Error('OAuth client id is required');
  }

  const url = new URL(`${config.lightdashUrl}${LIGHTDASH_OAUTH_AUTHORIZE_ENDPOINT}`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.oauthClientId);
  url.searchParams.set('redirect_uri', getOAuthCallbackUrl(config));
  url.searchParams.set('state', params.state);
  url.searchParams.set(
    'code_challenge',
    createHash('sha256').update(params.codeVerifier).digest('base64url'),
  );
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}
