/**
 * OAuth broker consent challenges / pending / codes / DCR clients (ADR-0007 / ADR-0019 / ADR-0040).
 *
 * Consent challenges, pending authorizations and authorization codes stay process-local.
 * Every one-time record is consumed with a predicate (`take*(id, accept)`) so validation
 * happens before the destructive consume, and nothing is ever restored afterwards.
 * Client registrations are write-through to `ClientDirectory` when a store is on.
 * Sealed mode (`sealedClients`) puts the registration inside `client_id` instead.
 * Multi-instance authorization-code exchange still needs sticky `/oauth/*` or a single replica.
 * Issued MCP access tokens are self-contained and do not depend on this store after exchange.
 */

import { randomBytes } from 'node:crypto';

import { CLIENT_DIRECTORY_TTL_MS, type ClientDirectory } from './client-directory.js';

import type { SealedClientCodec } from './sealed-client.js';

/** Authorization request fields shared by a consent challenge and an approved pending record. */
export interface AuthorizationRequest {
  /** MCP client's OAuth client_id (DCR or managed). */
  clientId: string;
  /** Exact redirect_uri the client sent (must match token exchange). */
  redirectUri: string;
  /** Optional MCP client state to echo back. */
  clientState?: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  /** Exact RFC 8707 MCP protected-resource URI requested by the client. */
  resource: string;
  /** Broker scope granted by policy (never the raw client request). */
  scope?: string;
}

/** Shown on the consent page; consumed once by the approving POST. */
/** The authorization request carried by a consent challenge, without consent bookkeeping. */
export function authorizationRequestOf(record: AuthorizationRequest): AuthorizationRequest {
  return {
    clientId: record.clientId,
    redirectUri: record.redirectUri,
    clientState: record.clientState,
    codeChallenge: record.codeChallenge,
    codeChallengeMethod: record.codeChallengeMethod,
    resource: record.resource,
    scope: record.scope,
  };
}

export interface ConsentChallenge extends AuthorizationRequest {
  consentId: string;
  /** SHA-256 of the pre-consent browser cookie. It cannot satisfy callback validation. */
  cookieDigest: string;
  createdAt: number;
}

/** Outcome of a predicate-guarded one-time take. `rejected` leaves the record in place. */
export type TakeResult<T> =
  { status: 'missing' } | { status: 'ok'; value: T } | { status: 'rejected' };

export type TakeCodeResult =
  TakeResult<IssuedAuthorizationCode> | { status: 'replayed'; familyId?: string };

export interface PendingAuthorization {
  /** Broker state sent to Lightdash (opaque). */
  brokerState: string;
  /** SHA-256 of the browser-binding cookie set when the authorization was approved. */
  browserBindingDigest: string;
  /** MCP client's OAuth client_id (from DCR). */
  clientId: string;
  /** MCP client's redirect_uri (must match token exchange). */
  redirectUri: string;
  /** Optional MCP client state to echo back. */
  clientState?: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  /** Exact RFC 8707 MCP protected-resource URI requested by the client. */
  resource: string;
  /** MCP authorization scope. This is not a downstream Lightdash scope. */
  scope?: string;
  createdAt: number;
}

export interface IssuedAuthorizationCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  /** Server-held downstream Lightdash access token; never return it directly to MCP clients. */
  accessToken: string;
  expiresIn?: number;
  tokenType: string;
  /**
   * Upstream Lightdash refresh token, held only until `/oauth/token` stores it.
   * Absent when refresh storage is off.
   */
  lightdashRefreshToken?: string;
  /** Exact RFC 8707 MCP protected-resource URI bound during authorization. */
  resource: string;
  /** MCP authorization scope. */
  scope?: string;
  /** Upstream access-token expiry measured from when the code exchange started. */
  upstreamExpiresAtMs?: number;
  createdAt: number;
}

export interface RegisteredClient {
  clientId: string;
  redirectUris: ReadonlySet<string>;
  createdAt: number;
}

/** Consent challenge TTL (RFC §8). */
export const DEFAULT_CONSENT_TTL_MS = 10 * 60 * 1000;
/** Pending authorize→callback state TTL. */
export const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;
/** Issued broker authorization code TTL (RFC 6749 recommends ≤10m; keep short). */
export const DEFAULT_CODE_TTL_MS = 60 * 1000;
/** Registered DCR clients TTL. Matches the durable directory so a restart cannot revive a dropped client. */
export const DEFAULT_CLIENT_TTL_MS = CLIENT_DIRECTORY_TTL_MS;
export const DEFAULT_MAX_PENDING = 10_000;
export const DEFAULT_MAX_CONSENTS = 10_000;
export const DEFAULT_MAX_CODES = 10_000;
export const DEFAULT_MAX_CLIENTS = 10_000;

export type OAuthBrokerStoreOptions = {
  consentTtlMs?: number;
  maxConsents?: number;
  pendingTtlMs?: number;
  codeTtlMs?: number;
  clientTtlMs?: number;
  maxPending?: number;
  maxCodes?: number;
  maxClients?: number;
  /** When set, register writes through and getClient reads through after a memory miss. */
  clientDirectory?: ClientDirectory;
  /**
   * When set, `client_id` is self-contained. Mutually exclusive with `clientDirectory`.
   * A memory miss still resolves the id. There is no expiry.
   */
  sealedClients?: SealedClientCodec;
};

/**
 * OAuth broker ephemeral store (ADR-0019). Pending and codes stay process-local.
 * Async methods keep call sites await-uniform for future backends if needed.
 */
export interface OAuthBrokerStore {
  registerClient(redirectUris: readonly string[]): Promise<RegisteredClient | undefined>;
  getClient(clientId: string): Promise<RegisteredClient | undefined>;
  isRedirectAllowedForClient(clientId: string, redirectUri: string): Promise<boolean>;
  createConsent(
    input: Omit<ConsentChallenge, 'consentId' | 'createdAt'>,
  ): Promise<ConsentChallenge | undefined>;
  /** Consumes the challenge only when `accept` returns true. */
  takeConsent(
    consentId: string,
    accept: (consent: ConsentChallenge) => boolean,
  ): Promise<TakeResult<ConsentChallenge>>;
  createPending(
    input: Omit<PendingAuthorization, 'brokerState' | 'createdAt'>,
  ): Promise<PendingAuthorization | undefined>;
  /** Consumes the pending record only when `accept` returns true (browser binding check). */
  takePending(
    brokerState: string,
    accept: (pending: PendingAuthorization) => boolean,
  ): Promise<TakeResult<PendingAuthorization>>;
  issueCode(
    pending: PendingAuthorization,
    tokens: {
      accessToken: string;
      expiresIn?: number;
      tokenType?: string;
      lightdashRefreshToken?: string;
      upstreamExpiresAtMs?: number;
    },
  ): Promise<IssuedAuthorizationCode | undefined>;
  /**
   * One-time code consume guarded by `accept` (redirect, client, resource, PKCE).
   * A rejected request leaves the code redeemable. A redeemed code becomes a short-lived
   * replay marker so reuse is detected (RFC 6749 §4.1.2). `familyId` is the refresh family
   * this redemption will create; it is in the marker from the start, so a replay that races
   * the refresh-store write still learns what to revoke.
   */
  takeCode(
    code: string,
    accept: (issued: IssuedAuthorizationCode) => boolean,
    familyId?: string,
  ): Promise<TakeCodeResult>;
  /** True when a redeemed code has since been replayed (checked after issuance completes). */
  codeReplayed(code: string): Promise<boolean>;
  /** Peek without consuming (tests / diagnostics). Prefer takeCode for grant paths. */
  getCode(code: string): Promise<IssuedAuthorizationCode | undefined>;
  deleteCode(code: string): Promise<void>;
}

/** In-memory pending OAuth broker state (single-instance / sticky routing). */
export class InMemoryOAuthBrokerStore implements OAuthBrokerStore {
  private readonly consents = new Map<string, ConsentChallenge>();
  private readonly pendingByBrokerState = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, IssuedAuthorizationCode>();
  /** Redeemed code → (family, redeemedAt). Kept for the code TTL to detect replay. */
  private readonly redeemedCodes = new Map<
    string,
    { familyId?: string; redeemedAt: number; replayed: boolean }
  >();
  private readonly consentTtlMs: number;
  private readonly maxConsents: number;
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly pendingTtlMs: number;
  private readonly codeTtlMs: number;
  private readonly clientTtlMs: number;
  private readonly maxPending: number;
  private readonly maxCodes: number;
  private readonly maxClients: number;
  private readonly clientDirectory: ClientDirectory | undefined;
  private readonly sealedClients: SealedClientCodec | undefined;

  constructor(options: OAuthBrokerStoreOptions = {}) {
    if (options.clientDirectory && options.sealedClients) {
      throw new Error('OAuth client directory and sealed client ids cannot both be set');
    }
    this.consentTtlMs = options.consentTtlMs ?? DEFAULT_CONSENT_TTL_MS;
    this.maxConsents = options.maxConsents ?? DEFAULT_MAX_CONSENTS;
    this.pendingTtlMs = options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
    this.codeTtlMs = options.codeTtlMs ?? DEFAULT_CODE_TTL_MS;
    this.clientTtlMs = options.clientTtlMs ?? DEFAULT_CLIENT_TTL_MS;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.maxCodes = options.maxCodes ?? DEFAULT_MAX_CODES;
    this.maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
    this.clientDirectory = options.clientDirectory;
    this.sealedClients = options.sealedClients;
  }

  /**
   * Registers a public MCP client with exact redirect URIs, or returns undefined
   * when the in-memory client cap is reached (after TTL cleanup).
   * A sealed id skips that cap. The cap only limits the cache, and the id stays valid after a restart.
   */
  async registerClient(redirectUris: readonly string[]): Promise<RegisteredClient | undefined> {
    this.cleanup();
    const createdAt = Date.now();
    if (this.sealedClients) {
      return this.rememberClient({
        clientId: this.sealedClients.seal({ redirectUris, createdAt }),
        redirectUris: new Set(redirectUris),
        createdAt,
      });
    }
    if (this.clients.size >= this.maxClients) {
      return undefined;
    }
    const client: RegisteredClient = {
      clientId: randomBytes(16).toString('base64url'),
      redirectUris: new Set(redirectUris),
      createdAt,
    };
    this.clients.set(client.clientId, client);
    if (this.clientDirectory) {
      try {
        await this.clientDirectory.put({
          clientId: client.clientId,
          redirectUris: [...client.redirectUris],
          createdAt: client.createdAt,
        });
      } catch (error) {
        this.clients.delete(client.clientId);
        const name = error instanceof Error ? error.name : 'Error';
        console.error(`OAuth client directory write failed (${name})`);
        return undefined;
      }
    }
    return client;
  }

  async getClient(clientId: string): Promise<RegisteredClient | undefined> {
    this.cleanup();
    const cached = this.clients.get(clientId);
    if (cached) return cached;
    if (this.sealedClients) {
      const sealed = this.sealedClients.open(clientId);
      if (!sealed) return undefined;
      return this.rememberClient({
        clientId,
        redirectUris: new Set(sealed.redirectUris),
        createdAt: sealed.createdAt,
      });
    }
    if (!this.clientDirectory) return undefined;
    const stored = await this.clientDirectory.get(clientId);
    if (!stored) return undefined;
    return this.rememberClient({
      clientId,
      redirectUris: new Set(stored.redirectUris),
      createdAt: stored.createdAt,
    });
  }

  private rememberClient(client: RegisteredClient): RegisteredClient {
    if (this.clients.size < this.maxClients) {
      this.clients.set(client.clientId, client);
    }
    return client;
  }

  /** True when clientId is registered and redirectUri is an exact registered URI. */
  async isRedirectAllowedForClient(clientId: string, redirectUri: string): Promise<boolean> {
    const client = await this.getClient(clientId);
    return client !== undefined && client.redirectUris.has(redirectUri);
  }

  /** Creates a consent challenge, or undefined when the in-memory cap is reached. */
  async createConsent(
    input: Omit<ConsentChallenge, 'consentId' | 'createdAt'>,
  ): Promise<ConsentChallenge | undefined> {
    this.cleanup();
    if (this.consents.size >= this.maxConsents) return undefined;
    const consent: ConsentChallenge = {
      ...input,
      consentId: randomBytes(32).toString('base64url'),
      createdAt: Date.now(),
    };
    this.consents.set(consent.consentId, consent);
    return consent;
  }

  async takeConsent(
    consentId: string,
    accept: (consent: ConsentChallenge) => boolean,
  ): Promise<TakeResult<ConsentChallenge>> {
    this.cleanup();
    return takeIf(this.consents, consentId, accept);
  }

  /**
   * Creates pending state, or returns undefined when the in-memory cap is reached
   * (after TTL cleanup).
   */
  async createPending(
    input: Omit<PendingAuthorization, 'brokerState' | 'createdAt'>,
  ): Promise<PendingAuthorization | undefined> {
    this.cleanup();
    if (this.pendingByBrokerState.size >= this.maxPending) {
      return undefined;
    }
    const pending: PendingAuthorization = {
      ...input,
      brokerState: randomBytes(24).toString('base64url'),
      createdAt: Date.now(),
    };
    this.pendingByBrokerState.set(pending.brokerState, pending);
    return pending;
  }

  async takePending(
    brokerState: string,
    accept: (pending: PendingAuthorization) => boolean,
  ): Promise<TakeResult<PendingAuthorization>> {
    this.cleanup();
    return takeIf(this.pendingByBrokerState, brokerState, accept);
  }

  async issueCode(
    pending: PendingAuthorization,
    tokens: {
      accessToken: string;
      expiresIn?: number;
      tokenType?: string;
      lightdashRefreshToken?: string;
      upstreamExpiresAtMs?: number;
    },
  ): Promise<IssuedAuthorizationCode | undefined> {
    this.cleanup();
    if (this.codes.size >= this.maxCodes) {
      return undefined;
    }
    const issued: IssuedAuthorizationCode = {
      code: randomBytes(32).toString('base64url'),
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: pending.codeChallengeMethod,
      accessToken: tokens.accessToken,
      expiresIn: tokens.expiresIn,
      tokenType: tokens.tokenType ?? 'Bearer',
      ...(tokens.lightdashRefreshToken
        ? { lightdashRefreshToken: tokens.lightdashRefreshToken }
        : {}),
      resource: pending.resource,
      scope: pending.scope,
      ...(tokens.upstreamExpiresAtMs === undefined
        ? {}
        : { upstreamExpiresAtMs: tokens.upstreamExpiresAtMs }),
      createdAt: Date.now(),
    };
    this.codes.set(issued.code, issued);
    return issued;
  }

  /** Predicate-guarded get+delete. No await between check and delete, so it is atomic here. */
  async takeCode(
    code: string,
    accept: (issued: IssuedAuthorizationCode) => boolean,
    familyId?: string,
  ): Promise<TakeCodeResult> {
    this.cleanup();
    const redeemed = this.redeemedCodes.get(code);
    if (redeemed) {
      redeemed.replayed = true;
      return redeemed.familyId === undefined
        ? { status: 'replayed' }
        : { status: 'replayed', familyId: redeemed.familyId };
    }
    const result = takeIf(this.codes, code, accept);
    if (result.status === 'ok') {
      this.redeemedCodes.set(code, { familyId, redeemedAt: Date.now(), replayed: false });
    }
    return result;
  }

  async codeReplayed(code: string): Promise<boolean> {
    return this.redeemedCodes.get(code)?.replayed === true;
  }

  /** Peek at an issued code without consuming it. */
  async getCode(code: string): Promise<IssuedAuthorizationCode | undefined> {
    this.cleanup();
    return this.codes.get(code);
  }

  /** Drop a code by id (non-atomic; prefer takeCode for grant paths). */
  async deleteCode(code: string): Promise<void> {
    this.codes.delete(code);
  }

  private cleanup(): void {
    const now = Date.now();
    // TTL boundaries are inclusive (expired at exactly createdAt + ttl), except clients.
    dropWhere(this.consents, (v) => now - v.createdAt >= this.consentTtlMs);
    dropWhere(this.redeemedCodes, (v) => now - v.redeemedAt >= this.codeTtlMs);
    dropWhere(this.pendingByBrokerState, (v) => now - v.createdAt >= this.pendingTtlMs);
    dropWhere(this.codes, (v) => now - v.createdAt >= this.codeTtlMs);
    dropWhere(this.clients, (v) => now - v.createdAt > this.clientTtlMs);
  }
}

function dropWhere<T>(map: Map<string, T>, expired: (value: T) => boolean): void {
  for (const [key, value] of map) {
    if (expired(value)) map.delete(key);
  }
}

/** Synchronous check-then-delete: the predicate runs before the record is consumed. */
function takeIf<T>(map: Map<string, T>, key: string, accept: (value: T) => boolean): TakeResult<T> {
  const value = map.get(key);
  if (value === undefined) return { status: 'missing' };
  if (!accept(value)) return { status: 'rejected' };
  map.delete(key);
  return { status: 'ok', value };
}
