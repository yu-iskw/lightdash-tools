/**
 * Broker-owned MCP client trust policy (RFC §7, consent policy setting).
 *
 * - `dynamicRegistration`: open RFC 7591 registration at `/oauth/register` (default on).
 * - `managedClients`: operator-registered public clients with fixed redirect URIs.
 * - `consent`: `required` shows the broker approval page before redirecting to Lightdash.
 *   `skip` is accepted only when dynamic registration is off, because an open registration
 *   endpoint plus a skipped approval lets anyone obtain a victim's Lightdash access by
 *   registering their own redirect URI (confused deputy).
 */

import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { isAllowedClientRedirectUri } from '../auth/oauth-broker/redirect-uri.js';

import {
  ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT,
  ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION,
  ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE,
} from './env.js';
import { parseBooleanEnv, readEnv } from './read-env.js';

export type OAuthConsentPolicy = 'required' | 'skip';

export interface ManagedOAuthClient {
  clientId: string;
  /** Operator-supplied label shown on the consent page as a verified name. */
  clientName: string;
  redirectUris: readonly string[];
}

export interface OAuthClientPolicy {
  dynamicRegistration: boolean;
  consent: OAuthConsentPolicy;
  managedClients: readonly ManagedOAuthClient[];
}

/** Default policy: open DCR with mandatory consent and no managed clients. */
export const DEFAULT_OAUTH_CLIENT_POLICY: OAuthClientPolicy = {
  dynamicRegistration: true,
  consent: 'required',
  managedClients: [],
};

/** The effective client policy: the configured one, else the default. */
export function oauthClientPolicyOf(config: {
  oauthClientPolicy?: OAuthClientPolicy;
}): OAuthClientPolicy {
  return config.oauthClientPolicy ?? DEFAULT_OAUTH_CLIENT_POLICY;
}

const MANAGED_CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const MAX_MANAGED_CLIENTS = 100;
const MAX_REDIRECTS_PER_CLIENT = 10;

const managedClientsFileSchema = z
  .object({
    clients: z
      .array(
        z
          .object({
            client_id: z.string().regex(MANAGED_CLIENT_ID_RE),
            client_name: z.string().trim().min(1).max(100),
            redirect_uris: z
              .array(z.string().refine(isAllowedClientRedirectUri, 'invalid redirect URI'))
              .min(1)
              .max(MAX_REDIRECTS_PER_CLIENT),
          })
          .strict(),
      )
      .max(MAX_MANAGED_CLIENTS),
  })
  .strict();

/** Parses the managed-clients JSON document. Throws with a sanitized message on any error. */
export function parseManagedClients(json: string, source: string): ManagedOAuthClient[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
  const parsed = managedClientsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    throw new Error(`${source} is invalid at "${where}": ${issue?.message ?? 'unknown error'}`);
  }
  const seen = new Set<string>();
  return parsed.data.clients.map((client) => {
    if (seen.has(client.client_id)) {
      throw new Error(`${source} lists client_id "${client.client_id}" more than once`);
    }
    seen.add(client.client_id);
    return {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUris: [...new Set(client.redirect_uris)],
    };
  });
}

function readConsent(raw: string | undefined): OAuthConsentPolicy {
  if (raw === undefined) return 'required';
  const value = raw.trim().toLowerCase();
  if (value === 'required' || value === 'skip') return value;
  throw new Error(`${ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT} must be required or skip`);
}

function readUtf8File(path: string): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE, read once at startup
  return readFileSync(path, 'utf8');
}

function readManagedClientsFile(
  path: string,
  readFile: (path: string) => string,
): ManagedOAuthClient[] {
  let text: string;
  try {
    text = readFile(path);
  } catch {
    throw new Error(`${ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE} could not be read`);
  }
  return parseManagedClients(text, ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE);
}

/**
 * Resolves the client policy for hosted OAuth. Settings are rejected outside OAuth mode
 * rather than silently ignored.
 */
export function resolveOAuthClientPolicy(
  env: NodeJS.ProcessEnv,
  oauthEnabled: boolean,
  readFile: (path: string) => string = readUtf8File,
): OAuthClientPolicy | undefined {
  const dcrRaw = readEnv(ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION, env);
  const consentRaw = readEnv(ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT, env);
  const managedPath = readEnv(ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE, env);

  if (!oauthEnabled) {
    const set = [
      dcrRaw && ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION,
      consentRaw && ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT,
      managedPath && ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE,
    ].filter(Boolean);
    if (set.length > 0) {
      throw new Error(`${set.join(', ')} requires hosted OAuth credentials`);
    }
    return undefined;
  }

  const dynamicRegistration = parseBooleanEnv(
    ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION,
    dcrRaw,
    true,
  );
  const consent = readConsent(consentRaw);

  const managedClients =
    managedPath === undefined ? [] : readManagedClientsFile(managedPath, readFile);

  if (consent === 'skip' && dynamicRegistration) {
    throw new Error(
      `${ENV_LIGHTDASH_TOOLS_OAUTH_CONSENT}=skip requires ` +
        `${ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION}=false. With open client registration, ` +
        `skipping broker consent lets any registered client obtain a user's Lightdash access.`,
    );
  }
  if (!dynamicRegistration && managedClients.length === 0) {
    throw new Error(
      `${ENV_LIGHTDASH_TOOLS_OAUTH_DYNAMIC_REGISTRATION}=false requires at least one client in ` +
        `${ENV_LIGHTDASH_TOOLS_OAUTH_MANAGED_CLIENTS_FILE}`,
    );
  }

  return { dynamicRegistration, consent, managedClients };
}
