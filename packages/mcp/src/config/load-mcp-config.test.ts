import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CONTENT_DEVELOPER_PROFILE_PATH,
  CONTENT_READER_PROFILE_PATH,
  SEMANTIC_LAYER_PROFILE_PATH,
} from '../profiles/index.js';

import { UNRESTRICTED_ENABLED_PROFILES } from './enabled-profiles.js';
import {
  ENV_LIGHTDASH_TOOLS_MCP_ALLOWED_ORIGINS,
  ENV_LIGHTDASH_TOOLS_MCP_AUTH_MODE,
  ENV_LIGHTDASH_TOOLS_MCP_EXPERIMENTAL_IDENTITY_OAUTH,
  ENV_LIGHTDASH_TOOLS_MCP_INSECURE_DEV,
  ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS,
  ENV_LIGHTDASH_TOOLS_MCP_PATH,
  ENV_LIGHTDASH_TOOLS_MCP_PROFILES,
  ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL,
  ENV_LIGHTDASH_TOOLS_MCP_REQUIRED_SCOPES,
  ENV_LIGHTDASH_TOOLS_MCP_SCOPES_SUPPORTED,
  ENV_LIGHTDASH_TOOLS_MCP_SHARED_KEY,
  ENV_LIGHTDASH_TOOLS_MCP_VALIDATE_TOKEN,
  ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS,
  ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS,
  ENV_LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED,
  ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT,
  ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION,
  ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_ID,
  ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET,
  ENV_LIGHTDASH_TOOLS_OAUTH_STORE,
  ENV_LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_PROJECT,
  ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY,
  ENV_LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL,
  ENV_LIGHTDASH_TOOLS_OAUTH_STORE_REDIS_URL,
} from './env.js';
import {
  emitMcpHttpSecurityWarnings,
  getOAuthCallbackUrl,
  loadMcpHttpConfig,
} from './load-mcp-config.js';

const originalEnv = { ...process.env };

function clearMcpEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('LIGHTDASH_TOOLS_MCP_') ||
      key.startsWith('LIGHTDASH_TOOLS_OAUTH_') ||
      key.startsWith('MCP_')
    ) {
      delete process.env[key];
    }
  }
  delete process.env.LIGHTDASH_URL;
  delete process.env.LIGHTDASH_API_KEY;
  delete process.env.PORT;
}

function setOAuthCreds(): void {
  process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
  process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] = 'https://mcp.example.com';
  process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_ID] = 'client-id';
  process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET] = 'client-secret';
}

beforeEach(() => {
  clearMcpEnv();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe('loadMcpHttpConfig', () => {
  it('defaults promptContextPolicy to compact and accepts overrides', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    expect(loadMcpHttpConfig().promptContextPolicy).toBe('compact');

    process.env.LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT = 'embedded';
    expect(loadMcpHttpConfig().promptContextPolicy).toBe('embedded');
  });

  it('fails closed on invalid LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env.LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT = 'uri-only';
    expect(() => loadMcpHttpConfig()).toThrow(/LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT/);
  });

  it('uses explicit promptContextPolicy and skips invalid env resolve', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env.LIGHTDASH_TOOLS_MCP_PROMPT_CONTEXT = 'uri-only';
    const config = loadMcpHttpConfig(process.env, { promptContextPolicy: 'compact' });
    expect(config.promptContextPolicy).toBe('compact');
  });

  it('prefers LIGHTDASH_TOOLS_MCP_HTTP_PORT over MCP_HTTP_PORT', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.LIGHTDASH_TOOLS_MCP_HTTP_PORT = '3200';
    process.env.MCP_HTTP_PORT = '3100';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.port).toBe(3200);
  });

  it('uses platform PORT when dedicated MCP port env is unset', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.PORT = '8080';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.port).toBe(8080);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('prefers LIGHTDASH_TOOLS_MCP_HTTP_PORT over platform PORT', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.LIGHTDASH_TOOLS_MCP_HTTP_PORT = '3200';
    process.env.PORT = '8080';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.port).toBe(3200);
  });

  it('prefers obsolete MCP_HTTP_PORT over platform PORT', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.MCP_HTTP_PORT = '3300';
    process.env.PORT = '8080';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.port).toBe(3300);
    expect(console.warn).toHaveBeenCalled();
  });

  it('ignores invalid platform PORT when dedicated MCP port is set', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.LIGHTDASH_TOOLS_MCP_HTTP_PORT = '3200';
    process.env.PORT = 'not-a-port';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.port).toBe(3200);
  });

  it('infers OAuth when client id, secret, and public URL are set', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] =
      'https://mcp.example.com/semantic-layer/v1/mcp/';

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('lightdash-oauth');
    expect(config.publicUrl).toBe('https://mcp.example.com');
    expect(config.oauthClientId).toBe('client-id');
    expect(config.oauthClientSecret?.expose()).toBe('client-secret');
    expect(getOAuthCallbackUrl(config)).toBe('https://mcp.example.com/oauth/callback');
    expect(config.scopesSupported).toEqual([]);
  });

  it('strips organization-audit profile path from public URL', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] =
      'https://mcp.example.com/organization-audit/v1/mcp';

    const config = loadMcpHttpConfig();
    expect(config.publicUrl).toBe('https://mcp.example.com');
  });

  it('strips content-reader profile path from public URL', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] =
      'https://mcp.example.com/content-reader/v1/mcp';

    const config = loadMcpHttpConfig();
    expect(config.publicUrl).toBe('https://mcp.example.com');
  });

  it('requires both OAuth client id and secret together', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] = 'https://mcp.example.com';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_ID] = 'client-id';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET);
  });

  it('requires public URL when OAuth credentials are set', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_ID] = 'client-id';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CLIENT_SECRET] = 'client-secret';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL);
  });

  it('infers shared-key when SHARED_KEY is set', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_SHARED_KEY] = 'secret';

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('shared-key');
    expect(config.sharedKey?.expose()).toBe('secret');
  });

  it('maps MCP_AUTH_ENABLED + MCP_API_KEY to shared-key', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.MCP_AUTH_ENABLED = '1';
    process.env.MCP_API_KEY = 'secret';

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('shared-key');
    expect(config.sharedKey?.expose()).toBe('secret');
  });

  it('rejects obsolete AUTH_MODE env', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_AUTH_MODE] = 'lightdash-oauth';

    expect(() => loadMcpHttpConfig()).toThrow(/is removed/);
  });

  it('rejects obsolete EXPERIMENTAL_IDENTITY_OAUTH env', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_EXPERIMENTAL_IDENTITY_OAUTH] = '1';

    expect(() => loadMcpHttpConfig()).toThrow(/is removed/);
  });

  it('rejects required scopes in OAuth mode', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_REQUIRED_SCOPES] = 'mcp:read';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_REQUIRED_SCOPES);
  });

  it('rejects scopes_supported in OAuth mode', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_SCOPES_SUPPORTED] = 'mcp:read';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_SCOPES_SUPPORTED);
  });

  it('rejects unauthenticated HTTP in production', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'production';

    expect(() => loadMcpHttpConfig()).toThrow(/not allowed in production/);
  });

  it('allows unauthenticated HTTP when NODE_ENV is development', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('none');
  });

  it('rejects obsolete INSECURE_DEV env', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_INSECURE_DEV] = '1';

    expect(() => loadMcpHttpConfig()).toThrow(/is removed/);
  });

  it('rejects non-HTTPS public URL in OAuth mode', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] = 'http://mcp.example.com';

    expect(() => loadMcpHttpConfig()).toThrow(/must use https:\/\//);
  });

  it('allows local HTTP public URL without insecure flag', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] = 'http://127.0.0.1:3100';

    const config = loadMcpHttpConfig();
    expect(config.publicUrl).toBe('http://127.0.0.1:3100');
  });

  it('parses extra invoke origins in OAuth mode including non-loopback http', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS] =
      'http://mcp.ilb.internal, https://mcp.example.com';

    const config = loadMcpHttpConfig();
    expect(config.invokeOrigins.map((origin) => origin.origin)).toEqual([
      'http://mcp.ilb.internal',
    ]);
  });

  it('rejects invalid invoke origins in OAuth mode', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS] = 'not-a-url';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS);
  });

  it('ignores invoke origins outside OAuth mode', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS] = 'not-a-url';

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('none');
    expect(config.invokeOrigins).toEqual([]);
  });

  it('warns for non-loopback http invoke origins', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_INVOKE_ORIGINS] = 'http://mcp.ilb.internal';
    const config = loadMcpHttpConfig();
    emitMcpHttpSecurityWarnings(config);
    expect(vi.mocked(console.warn).mock.calls.flat().join('\n')).toMatch(
      /non-loopback http origins/,
    );
  });

  it('rejects VALIDATE_TOKEN=false in production', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_VALIDATE_TOKEN] = 'false';
    process.env.NODE_ENV = 'production';

    expect(() => loadMcpHttpConfig()).toThrow(/not allowed in production/);
  });

  it('allows VALIDATE_TOKEN=false in development', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_VALIDATE_TOKEN] = 'false';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.validateToken).toBe(false);
  });

  it('keeps default mcpPath when MCP_PROFILES is unset', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';

    const config = loadMcpHttpConfig();
    expect(config.enabledProfiles).toEqual(UNRESTRICTED_ENABLED_PROFILES);
    expect(config.mcpPath).toBe(SEMANTIC_LAYER_PROFILE_PATH);
  });

  it('keeps semantic-layer mcpPath when that id is in the allowlist', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PROFILES] = 'semantic-layer, content-reader';

    const config = loadMcpHttpConfig();
    expect(config.enabledProfiles.restricted).toBe(true);
    expect(config.mcpPath).toBe(SEMANTIC_LAYER_PROFILE_PATH);
  });

  it('uses first PROFILE_IDS-enabled mcpPath when semantic-layer is omitted', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PROFILES] = 'content-reader,content-developer';

    const config = loadMcpHttpConfig();
    expect(config.mcpPath).toBe(CONTENT_DEVELOPER_PROFILE_PATH);
  });

  it('rejects unknown MCP_PROFILES ids and empty segments', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PROFILES] = 'not-a-profile';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_PROFILES);

    process.env[ENV_LIGHTDASH_TOOLS_MCP_PROFILES] = 'content-reader,';
    expect(() => loadMcpHttpConfig()).toThrow(/empty segments/);
  });

  it('still strips disabled profile suffixes from PUBLIC_URL', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PROFILES] = 'content-reader';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] =
      'https://mcp.example.com/content-governance/v1/mcp';

    const config = loadMcpHttpConfig();
    expect(config.publicUrl).toBe('https://mcp.example.com');
    expect(config.mcpPath).toBe(CONTENT_READER_PROFILE_PATH);
  });

  it('rejects LIGHTDASH_TOOLS_MCP_PATH', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env.NODE_ENV = 'development';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PATH] = '/ignored';

    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_PATH);
  });

  it('emitMcpHttpSecurityWarnings mentions callback registration for OAuth', () => {
    setOAuthCreds();
    const config = loadMcpHttpConfig();
    emitMcpHttpSecurityWarnings(config);

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('/oauth/callback'));
  });

  it('emitMcpHttpSecurityWarnings warns when PUBLIC_URL is ngrok Free', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_MCP_PUBLIC_URL] = 'https://abc.ngrok-free.app';
    const config = loadMcpHttpConfig();
    emitMcpHttpSecurityWarnings(config);

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ngrok Free'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Cloudflare Tunnel'));
  });

  it('reads config from an explicit env object', () => {
    const env = {
      LIGHTDASH_URL: 'https://app.lightdash.cloud',
      [ENV_LIGHTDASH_TOOLS_MCP_SHARED_KEY]: 'secret',
      LIGHTDASH_TOOLS_MCP_HTTP_PORT: '3200',
    } as NodeJS.ProcessEnv;

    const config = loadMcpHttpConfig(env);
    expect(config.authMode).toBe('shared-key');
    expect(config.port).toBe(3200);
  });

  it('keeps default scopes for shared-key mode', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_SHARED_KEY] = 'secret';

    const config = loadMcpHttpConfig();
    expect(config.scopesSupported).toEqual(['read', 'write', 'mcp:read', 'mcp:write']);
  });

  it('does not require ALLOWED_ORIGINS for production OAuth (non-browser agents)', () => {
    setOAuthCreds();
    process.env.NODE_ENV = 'production';
    delete process.env[ENV_LIGHTDASH_TOOLS_MCP_ALLOWED_ORIGINS];

    const config = loadMcpHttpConfig();
    expect(config.authMode).toBe('lightdash-oauth');
    expect(config.allowedOrigins).toEqual([]);
  });

  it('loads sealed refresh only with explicit experimental risk acceptance', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'sealed';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED);

    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_ALLOW_EXPERIMENTAL_SEALED] = 'true';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS);

    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '604801';
    expect(() => loadMcpHttpConfig()).toThrow('from 1 to 604800');

    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '604800';
    const config = loadMcpHttpConfig();
    expect(config.oauthRefresh).toEqual({
      kind: 'sealed',
      maxSessionSeconds: 604800,
      accessMaxSeconds: 900,
    });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('experimental'));
  });

  it('bounds the access cap and rejects refresh-only settings without a store', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS] = '900';
    expect(() => loadMcpHttpConfig()).toThrow(
      `${ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS} requires`,
    );

    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'redis';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY] = Buffer.alloc(32, 4).toString('base64');
    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '7776000';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_REDIS_URL] = 'redis://localhost:6379';
    expect(loadMcpHttpConfig().oauthRefresh?.accessMaxSeconds).toBe(900);

    for (const bad of ['59', '3601', '1.5']) {
      process.env[ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS] = bad;
      expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS);
    }
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_ACCESS_MAX_SECONDS] = '60';
    expect(loadMcpHttpConfig().oauthRefresh?.accessMaxSeconds).toBe(60);

    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '7776001';
    expect(() => loadMcpHttpConfig()).toThrow('from 1 to 7776000');
  });

  it('defaults to open registration with mandatory consent', () => {
    setOAuthCreds();
    expect(loadMcpHttpConfig().oauthClientPolicy).toEqual({
      dynamicRegistration: true,
      consent: 'required',
      managedClients: [],
    });
  });

  it('refuses to skip consent while dynamic registration is enabled', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT] = 'skip';
    expect(() => loadMcpHttpConfig()).toThrow(
      `${ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION}=false`,
    );
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT] = 'sometimes';
    expect(() => loadMcpHttpConfig()).toThrow('required or skip');
  });

  it('rejects client policy settings outside OAuth mode', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_SHARED_KEY] = 'shared';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT] = 'required';
    expect(() => loadMcpHttpConfig()).toThrow('requires hosted OAuth credentials');
  });

  it('rejects an unknown refresh store kind', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'memory';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '60';
    expect(() => loadMcpHttpConfig()).toThrow('sealed, postgres, redis, or firestore');
  });

  it('leaves refresh disabled when the store env is unset', () => {
    setOAuthCreds();
    const config = loadMcpHttpConfig();
    expect(config.oauthRefresh).toBeUndefined();
  });

  it('requires the store key, session cap, and connection when refresh is enabled', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'postgres';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY);

    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY] = Buffer.alloc(32, 4).toString('base64');
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS);

    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '3600';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL);

    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_POSTGRES_URL] = 'postgres://localhost/refresh';
    const config = loadMcpHttpConfig();
    expect(config.oauthRefresh?.kind).toBe('postgres');
    expect(config.oauthRefresh?.maxSessionSeconds).toBe(3600);
    if (config.oauthRefresh?.kind !== 'postgres') {
      throw new Error('expected the postgres refresh store');
    }
    expect(config.oauthRefresh.postgresUrl.expose()).toBe('postgres://localhost/refresh');
  });

  it('rejects a store key that is not 32 bytes', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'redis';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY] = 'short';
    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '60';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_REDIS_URL] = 'redis://localhost:6379';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY);
  });

  it('rejects refresh storage without hosted OAuth', () => {
    process.env.LIGHTDASH_URL = 'https://app.lightdash.cloud';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'redis';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_OAUTH_STORE);
  });

  it('loads firestore refresh storage with the default collection and rejects unsafe session caps', () => {
    setOAuthCreds();
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE] = 'firestore';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_KEY] = Buffer.alloc(32, 4).toString('base64');
    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '86400';
    process.env[ENV_LIGHTDASH_TOOLS_OAUTH_STORE_FIRESTORE_PROJECT] = 'demo-project';

    const config = loadMcpHttpConfig();
    expect(config.oauthRefresh?.kind).toBe('firestore');
    if (config.oauthRefresh?.kind !== 'firestore') {
      throw new Error('expected the firestore refresh store');
    }
    expect(config.oauthRefresh.firestoreProjectId).toBe('demo-project');
    expect(config.oauthRefresh.firestoreCollection).toBe('oauth_refresh');

    process.env[ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS] = '999999999999999';
    expect(() => loadMcpHttpConfig()).toThrow(ENV_LIGHTDASH_TOOLS_MCP_MAX_SESSION_SECONDS);
  });
});
