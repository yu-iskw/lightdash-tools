import { requirePublicUrl } from '../../config/public-url.js';
import { sendJson } from '../../transports/http-response.js';
import { extractBearerToken } from '../bearer.js';
import { resourceOriginForRequest } from '../oauth-broker/invoke-origins.js';
import { verifyMcpAccessToken } from '../oauth-broker/mcp-access-token.js';

import { validateLightdashAccessToken } from './lightdash-token-validation.js';
import {
  buildOAuthProtectedResourceMetadata,
  getProtectedResourceMetadataPathUrl,
} from './oauth-protected-resource.js';
import { TokenValidationError } from './token-validation-error.js';
import { buildWwwAuthenticateHeader } from './www-authenticate.js';

import type { McpHttpConfig } from '../../config/load-mcp-config.js';
import type { ValidatedLightdashUser } from './lightdash-token-validation.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface OAuthAuthSuccess {
  ok: true;
  /** Server-held downstream Lightdash credential. Never sourced directly from the MCP bearer. */
  accessToken: string;
  user: ValidatedLightdashUser;
}

export interface OAuthAuthFailure {
  ok: false;
  status: number;
  body: Record<string, string>;
  wwwAuthenticate?: string;
  headers?: Record<string, string>;
}

export type OAuthAuthResult = OAuthAuthFailure | OAuthAuthSuccess;

/** Builds the standard missing-Bearer challenge for a profile MCP path. */
export function buildBearerRequiredFailure(
  config: McpHttpConfig,
  mcpPath: string,
  resourceOrigin: string,
): OAuthAuthFailure {
  const resourceMetadataUrl = getProtectedResourceMetadataPathUrl(config, mcpPath, resourceOrigin);
  const scope = config.requiredScopes.join(' ');
  return {
    ok: false,
    status: 401,
    body: {
      error: 'invalid_request',
      error_description: 'Bearer access token required',
    },
    wwwAuthenticate: buildWwwAuthenticateHeader({ resourceMetadataUrl, scope }),
  };
}

function invalidMcpTokenFailure(resourceMetadataUrl: string, scope: string): OAuthAuthFailure {
  const description = 'Invalid, expired, or wrong-audience MCP access token';
  return {
    ok: false,
    status: 401,
    body: {
      error: 'invalid_token',
      error_description: description,
    },
    wwwAuthenticate: buildWwwAuthenticateHeader({
      resourceMetadataUrl,
      scope,
      error: 'invalid_token',
      errorDescription: description,
    }),
  };
}

export async function authenticateLightdashOAuth(
  req: IncomingMessage,
  config: McpHttpConfig,
  mcpPath: string,
): Promise<OAuthAuthResult> {
  const resourceOrigin = resourceOriginForRequest(
    req,
    config.invokeOrigins,
    requirePublicUrl(config, 'OAuth resource origin'),
  );
  const resourceMetadataUrl = getProtectedResourceMetadataPathUrl(config, mcpPath, resourceOrigin);
  const expectedResource = buildOAuthProtectedResourceMetadata(
    config,
    mcpPath,
    resourceOrigin,
  ).resource;
  const scope = config.requiredScopes.join(' ');
  const token = extractBearerToken(req);

  if (!token) {
    return buildBearerRequiredFailure(config, mcpPath, resourceOrigin);
  }

  // The MCP resource server accepts only tokens minted by its co-located authorization
  // server and bound to this exact profile resource. Raw Lightdash tokens fail here and
  // are never passed through to the downstream API.
  const brokerToken = verifyMcpAccessToken(config, token, expectedResource);
  if (!brokerToken) {
    return invalidMcpTokenFailure(resourceMetadataUrl, scope);
  }

  // OAuth mode refuses required scopes at startup (ADR-0006): authorization is Lightdash
  // RBAC plus the profile tool surface.
  try {
    const user = await validateLightdashAccessToken(config, brokerToken.lightdashAccessToken);
    return {
      ok: true,
      accessToken: brokerToken.lightdashAccessToken,
      user,
    };
  } catch (error) {
    if (error instanceof TokenValidationError && error.reason === 'upstream_unavailable') {
      const headers =
        error.retryAfterSeconds !== undefined
          ? { 'Retry-After': String(error.retryAfterSeconds) }
          : undefined;
      return {
        ok: false,
        status: 503,
        body: {
          error: 'temporarily_unavailable',
          error_description: error.message,
        },
        headers,
      };
    }

    return invalidMcpTokenFailure(resourceMetadataUrl, scope);
  }
}

export function writeOAuthAuthFailure(res: ServerResponse, failure: OAuthAuthFailure): void {
  const headers: Record<string, string> = { ...failure.headers };
  if (failure.wwwAuthenticate) {
    headers['WWW-Authenticate'] = failure.wwwAuthenticate;
  }
  sendJson(
    res,
    failure.status,
    failure.body,
    Object.keys(headers).length > 0 ? headers : undefined,
  );
}
