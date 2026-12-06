import { OAUTH_AUTHORIZE_PATH, OAUTH_REGISTER_PATH, OAUTH_TOKEN_PATH } from '../../config/env.js';
import { type McpHttpConfig } from '../../config/load-mcp-config.js';
import { oauthClientPolicyOf } from '../../config/oauth-client-policy.js';
import { requirePublicUrl } from '../../config/public-url.js';

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  /** Present only while dynamic client registration is enabled. */
  registration_endpoint?: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  scopes_supported: string[];
  /** RFC 9207: every authorization response (success or error) carries `iss`. */
  authorization_response_iss_parameter_supported: boolean;
}

/** Every grant the broker implements; refresh is advertised only when a store is configured. */
export const BROKER_GRANT_TYPES: readonly string[] = ['authorization_code', 'refresh_token'];

export function brokerGrantTypes(config: McpHttpConfig): string[] {
  return config.oauthRefresh ? [...BROKER_GRANT_TYPES] : ['authorization_code'];
}

/**
 * RFC 8414 metadata for the MCP-hosted OAuth broker. The issuer is PUBLIC_URL and every
 * endpoint lives on it, whichever origin served the request (one canonical issuer).
 */
export function buildBrokerAuthorizationServerMetadata(
  config: McpHttpConfig,
): AuthorizationServerMetadata {
  const issuer = requirePublicUrl(config, 'authorization server metadata');
  return {
    issuer,
    authorization_endpoint: `${issuer}${OAUTH_AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${OAUTH_TOKEN_PATH}`,
    ...(oauthClientPolicyOf(config).dynamicRegistration
      ? { registration_endpoint: `${issuer}${OAUTH_REGISTER_PATH}` }
      : {}),
    response_types_supported: ['code'],
    grant_types_supported: brokerGrantTypes(config),
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: config.scopesSupported,
    authorization_response_iss_parameter_supported: true,
  };
}
