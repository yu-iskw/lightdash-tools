/**
 * Strict OAuth request body handling (RFC §5.1).
 *
 * Token and consent requests are form-encoded only (RFC 6749 §4.1.3). A singleton parameter
 * that appears twice is rejected before any state is touched, so `params.get()` can never
 * silently pick one of them. Client registration is JSON only (RFC 7591 §3.1).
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
] as const;

/** Longest single parameter value accepted (tokens are well under this). */
const MAX_PARAM_LENGTH = 16 * 1024;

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

function invalidRequest(res: ServerResponse, description: string): undefined {
  sendJson(res, 400, { error: 'invalid_request', error_description: description });
  return undefined;
}

/**
 * Reads a form-encoded OAuth request body and rejects duplicate singleton parameters.
 * Sends the error response itself and returns undefined on failure.
 */
export async function readOAuthParams(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodyBytes: number,
): Promise<URLSearchParams | undefined> {
  const rawBuf = await readBody(req, res, maxBodyBytes);
  if (rawBuf === undefined) return undefined;

  if (mediaType(req) !== 'application/x-www-form-urlencoded') {
    return invalidRequest(res, 'Content-Type must be application/x-www-form-urlencoded');
  }
  const params = new URLSearchParams(rawBuf.toString('utf8'));
  const invalid = findInvalidParam(params);
  if (invalid !== undefined) {
    return invalidRequest(res, `Parameter ${invalid} is repeated or too long`);
  }
  return params;
}

/**
 * Reads a JSON object body (client registration). Sends the error response itself and
 * returns undefined on failure.
 */
export async function readJsonObject(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodyBytes: number,
): Promise<Record<string, unknown> | undefined> {
  const rawBuf = await readBody(req, res, maxBodyBytes);
  if (rawBuf === undefined) return undefined;
  if (mediaType(req) !== 'application/json') {
    return invalidRequest(res, 'Content-Type must be application/json');
  }
  let parsed: unknown;
  try {
    parsed = parseJsonBody(rawBuf);
  } catch {
    return invalidRequest(res, 'Invalid JSON body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return invalidRequest(res, 'Body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function mediaType(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
}
