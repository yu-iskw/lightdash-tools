import { getOAuthCallbackUrl, type McpHttpConfig } from '../../config/load-mcp-config.js';
import {
  LIGHTDASH_OAUTH_AUTHORIZE_ENDPOINT,
  LIGHTDASH_OAUTH_TOKEN_ENDPOINT,
} from '../lightdash-oauth-upstream-contract.js';

export interface LightdashTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

function parseLightdashTokenResponse(body: unknown): LightdashTokenResponse {
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as { access_token?: unknown }).access_token !== 'string' ||
    (body as { access_token: string }).access_token.length === 0
  ) {
    throw new Error('Lightdash token response missing access_token');
  }
  const record = body as Record<string, unknown>;
  return {
    access_token: record.access_token as string,
    token_type: typeof record.token_type === 'string' ? record.token_type : undefined,
    expires_in: typeof record.expires_in === 'number' ? record.expires_in : undefined,
    refresh_token: typeof record.refresh_token === 'string' ? record.refresh_token : undefined,
    scope: typeof record.scope === 'string' ? record.scope : undefined,
  };
}

export class LightdashTokenRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'LightdashTokenRequestError';
    this.status = status;
  }
}

const LIGHTDASH_TOKEN_TIMEOUT_MS = 30_000;
const OAUTH_ERROR_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** True when the refresh should be retried and the stored handle kept. */
export function isRetryableLightdashTokenError(error: unknown): boolean {
  if (error instanceof LightdashTokenRequestError) {
    return error.status >= 500 || error.status === 429;
  }
  // `fetch` reports a network failure as TypeError and a timeout as TimeoutError/AbortError.
  return (
    error instanceof TypeError ||
    (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
  );
}

/** Exchanges an authorization code at Lightdash using the server-held confidential client. */
export async function exchangeLightdashAuthorizationCode(
  config: McpHttpConfig,
  code: string,
): Promise<LightdashTokenResponse> {
  const credentials = requireClientCredentials(config);
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: getOAuthCallbackUrl(config),
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
  });
  return postLightdashToken(config, body);
}

/** Exchanges a Lightdash refresh token. The refresh token rotates on success. */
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

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(LIGHTDASH_TOKEN_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const code = readOAuthErrorCode(text);
    throw new LightdashTokenRequestError(
      response.status,
      code
        ? `Lightdash token exchange failed (${response.status}: ${code})`
        : `Lightdash token exchange failed (${response.status})`,
    );
  }

  try {
    return parseLightdashTokenResponse(await response.json());
  } catch {
    throw new LightdashTokenRequestError(502, 'Lightdash token response was not a token');
  }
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
 * authorization leg. They must not be forwarded blindly to Lightdash: the downstream
 * authorization leg has a different client and protected resource. The broker state is the
 * only client-flow correlation value propagated upstream.
 */
export function buildLightdashAuthorizeUrl(
  config: McpHttpConfig,
  params: {
    state: string;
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
  return url.toString();
}
