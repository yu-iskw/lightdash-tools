/**
 * OAuth broker pending / codes / DCR clients (ADR-0007 / ADR-0019).
 *
 * Pending authorizations and authorization codes stay process-local.
 * Client registrations are write-through to `ClientDirectory` when a store is on.
 * Sealed mode (`sealedClients`) puts the registration inside `client_id` instead.
 * Multi-instance authorization-code exchange still needs sticky `/oauth/*` or a single replica.
 * Issued MCP access tokens are self-contained and do not depend on this store after exchange.
 */

import { randomBytes } from 'node:crypto';

import { CLIENT_DIRECTORY_TTL_MS, type ClientDirectory } from './client-directory.js';

import type { SealedClientCodec } from './sealed-client.js';

export interface PendingAuthorization {
  /** Broker state sent to Lightdash (opaque). */
  brokerState: string;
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
  createdAt: number;
}

export interface RegisteredClient {
  clientId: string;
  redirectUris: ReadonlySet<string>;
  createdAt: number;
}

/** Pending authorize→callback state TTL. */
export const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;
/** Issued broker authorization code TTL (RFC 6749 recommends ≤10m; keep short). */
export const DEFAULT_CODE_TTL_MS = 60 * 1000;
/** Registered DCR clients TTL. Matches the durable directory so a restart cannot revive a dropped client. */
export const DEFAULT_CLIENT_TTL_MS = CLIENT_DIRECTORY_TTL_MS;
export const DEFAULT_MAX_PENDING = 10_000;
export const DEFAULT_MAX_CODES = 10_000;
export const DEFAULT_MAX_CLIENTS = 10_000;

export type OAuthBrokerStoreOptions = {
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
  createPending(
    input: Omit<PendingAuthorization, 'brokerState' | 'createdAt'>,
  ): Promise<PendingAuthorization | undefined>;
  takePending(brokerState: string): Promise<PendingAuthorization | undefined>;
  issueCode(
    pending: PendingAuthorization,
    tokens: {
      accessToken: string;
      expiresIn?: number;
      tokenType?: string;
      lightdashRefreshToken?: string;
    },
  ): Promise<IssuedAuthorizationCode | undefined>;
  /** Atomic get+delete for one-time code consume. */
  takeCode(code: string): Promise<IssuedAuthorizationCode | undefined>;
  /**
   * Re-insert a previously taken code with remaining TTL based on `createdAt`
   * and store `codeTtlMs`. Skips when already expired.
   */
  restoreCode(issued: IssuedAuthorizationCode): Promise<void>;
  /** Peek without consuming (tests / diagnostics). Prefer takeCode for grant paths. */
  getCode(code: string): Promise<IssuedAuthorizationCode | undefined>;
  deleteCode(code: string): Promise<void>;
}

/** In-memory pending OAuth broker state (single-instance / sticky routing). */
export class InMemoryOAuthBrokerStore implements OAuthBrokerStore {
  private readonly pendingByBrokerState = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, IssuedAuthorizationCode>();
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
   */
  async registerClient(redirectUris: readonly string[]): Promise<RegisteredClient | undefined> {
    this.cleanup();
    const createdAt = Date.now();
    if (this.sealedClients) {
      return this.registerSealedClient(redirectUris, createdAt);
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

  /** Sealed registrations stay valid after this process drops its cache. The cap only limits the cache. */
  private registerSealedClient(
    redirectUris: readonly string[],
    createdAt: number,
  ): RegisteredClient | undefined {
    const codec = this.sealedClients;
    if (!codec) return undefined;
    let clientId: string;
    try {
      clientId = codec.seal({ redirectUris, createdAt });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      console.error(`OAuth sealed client id failed (${name})`);
      return undefined;
    }
    return this.rememberClient({
      clientId,
      redirectUris: new Set(redirectUris),
      createdAt,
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

  async takePending(brokerState: string): Promise<PendingAuthorization | undefined> {
    this.cleanup();
    const pending = this.pendingByBrokerState.get(brokerState);
    if (!pending) return undefined;
    this.pendingByBrokerState.delete(brokerState);
    return pending;
  }

  async issueCode(
    pending: PendingAuthorization,
    tokens: {
      accessToken: string;
      expiresIn?: number;
      tokenType?: string;
      lightdashRefreshToken?: string;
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
      createdAt: Date.now(),
    };
    this.codes.set(issued.code, issued);
    return issued;
  }

  /** Atomic get+delete of an issued authorization code. */
  async takeCode(code: string): Promise<IssuedAuthorizationCode | undefined> {
    this.cleanup();
    const issued = this.codes.get(code);
    if (!issued) return undefined;
    this.codes.delete(code);
    return issued;
  }

  /**
   * Re-insert a taken code if its original TTL has not elapsed.
   * In-memory expiry still uses `createdAt` + `codeTtlMs` on cleanup.
   */
  async restoreCode(issued: IssuedAuthorizationCode): Promise<void> {
    const remaining = this.codeTtlMs - (Date.now() - issued.createdAt);
    if (remaining <= 0) {
      return;
    }
    this.codes.set(issued.code, issued);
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
    for (const [key, value] of this.pendingByBrokerState) {
      if (now - value.createdAt > this.pendingTtlMs) {
        this.pendingByBrokerState.delete(key);
      }
    }
    for (const [key, value] of this.codes) {
      if (now - value.createdAt > this.codeTtlMs) {
        this.codes.delete(key);
      }
    }
    for (const [key, value] of this.clients) {
      if (now - value.createdAt > this.clientTtlMs) {
        this.clients.delete(key);
      }
    }
  }
}
