/**
 * Strict OAuth request parameter handling (RFC §5.1).
 *
 * Form encoding is primary. JSON bodies stay accepted for existing clients but follow the
 * same rules: a singleton parameter that appears twice, or as a JSON array, is rejected
 * before any state is touched, so `params.get()` can never silently pick one of them.
 */

import { parseJsonBody, readBody } from '../../transports/http-body.js';
import { sendJson } from '../../transports/http-response.js';

import type { IncomingMessage, ServerResponse } from 'node:http';

/** Parameters that must appear at most once in any OAuth request we accept. */
const SINGLETON_PARAMS = [
  'grant_type',
  'client_id',
  'client_secret',
  'refresh_token',
  'scope',
  'resource',
  'code',
  'redirect_uri',
  'code_verifier',
  'code_challenge',
  'code_challenge_method',
  'response_type',
  'state',
  'token',
  'token_type_hint',
  'consent_id',
  'decision',
  'client_name',
] as const;

const SINGLETON_SET: ReadonlySet<string> = new Set(SINGLETON_PARAMS);

/** Longest single parameter value accepted (tokens are well under this). */
const MAX_PARAM_LENGTH = 16 * 1024;

/** RFC 6749 §3.3 scope-token characters. */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const MAX_SCOPE_LENGTH = 1024;

/** Name of the first duplicated singleton or oversized parameter, else undefined. */
export function findInvalidParam(params: URLSearchParams): string | undefined {
  for (const name of SINGLETON_PARAMS) {
    if (params.getAll(name).length > 1) return name;
  }
  for (const [name, value] of params) {
    if (value.length > MAX_PARAM_LENGTH) return name;
  }
  return undefined;
}

/** True for a syntactically valid OAuth `scope` value. */
export function isValidScopeSyntax(scope: string): boolean {
  // Single spaces only: an empty token means a leading, trailing or doubled space.
  return (
    scope.length <= MAX_SCOPE_LENGTH &&
    scope.split(' ').every((token) => SCOPE_TOKEN_RE.test(token))
  );
}

/**
 * Grants the broker scopes policy allows: the requested tokens that appear in
 * `supported`. Unknown tokens are dropped (RFC 6749 §3.3 lets the AS ignore them) and the
 * token response then reports the scope actually issued. Returns undefined when none remain.
 */
export function grantBrokerScope(
  requested: string | undefined,
  supported: readonly string[],
): string | undefined {
  if (!requested) return undefined;
  const allowed = new Set(supported);
  const granted = [...new Set(requested.split(' '))].filter((token) => allowed.has(token)).sort();
  return granted.length > 0 ? granted.join(' ') : undefined;
}

function appendJsonValueToParams(params: URLSearchParams, key: string, value: unknown): void {
  if (typeof value === 'string') {
    params.append(key, value);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    params.append(key, String(value));
    return;
  }
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string') params.append(key, item);
  }
}

function invalidRequest(
  res: ServerResponse,
  description: string,
  headers?: Record<string, string>,
): undefined {
  sendJson(res, 400, { error: 'invalid_request', error_description: description }, headers);
  return undefined;
}

function jsonParams(
  res: ServerResponse,
  rawBuf: Buffer,
  headers?: Record<string, string>,
): URLSearchParams | undefined {
  let parsed: unknown;
  try {
    parsed = parseJsonBody(rawBuf);
  } catch {
    return invalidRequest(res, 'Invalid JSON body', headers);
  }
  if (parsed === undefined) return new URLSearchParams();
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return invalidRequest(res, 'Invalid JSON body', headers);
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (Array.isArray(value) && SINGLETON_SET.has(key)) {
      return invalidRequest(res, `Parameter ${key} must be a single value`, headers);
    }
    appendJsonValueToParams(params, key, value);
  }
  return params;
}

/**
 * Reads a form (or JSON) OAuth request body and rejects duplicate singleton parameters.
 * Sends the error response itself and returns undefined on failure.
 */
export async function readOAuthParams(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodyBytes: number,
  headers?: Record<string, string>,
): Promise<URLSearchParams | undefined> {
  const rawBuf = await readBody(req, res, maxBodyBytes);
  if (rawBuf === undefined) return undefined;

  const contentType = req.headers['content-type'] ?? '';
  const params =
    rawBuf.length === 0
      ? new URLSearchParams()
      : contentType.includes('application/json')
        ? jsonParams(res, rawBuf, headers)
        : new URLSearchParams(rawBuf.toString('utf8'));
  if (!params) return undefined;

  const invalid = findInvalidParam(params);
  if (invalid !== undefined) {
    sendJson(
      res,
      400,
      {
        error: 'invalid_request',
        error_description: `Parameter ${invalid} is repeated or too long`,
      },
      headers,
    );
    return undefined;
  }
  return params;
}
