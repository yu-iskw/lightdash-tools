/**
 * Test-only helpers that drive the broker the way a browser and an MCP client do:
 * authorize → consent page → approving POST (with the consent cookie) → Lightdash
 * redirect → callback (with the browser-binding cookie) → client redirect.
 */

import { EventEmitter } from 'node:events';

import type { OAuthBroker } from './routes.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const TEST_ISSUER_ORIGIN = 'https://mcp.example.com';
const AUTHORIZE_PATH = '/oauth/authorize';
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

export type MockResponse = ServerResponse & {
  statusCode: number;
  body: unknown;
  text: string;
  headers: Record<string, string[] | number | string | undefined>;
};

export function mockRes(): MockResponse {
  const state = {
    statusCode: 0,
    body: undefined as unknown,
    text: '',
    headers: {} as Record<string, string[] | number | string | undefined>,
  };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    get body() {
      return state.body;
    },
    get text() {
      return state.text;
    },
    get headers() {
      return state.headers;
    },
    headersSent: false,
    setHeader(name: string, value: string) {
      Object.assign(state.headers, { [name]: value });
    },
    writeHead(code: number, headers?: Record<string, string[] | number | string | undefined>) {
      state.statusCode = code;
      state.headers = { ...state.headers, ...headers };
      return res;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        state.text = text;
        try {
          state.body = JSON.parse(text) as unknown;
        } catch {
          state.body = text;
        }
      }
      return res;
    },
  };
  return res as unknown as MockResponse;
}

export function mockReq(
  method: string,
  url: string,
  body?: string,
  contentType = FORM_CONTENT_TYPE,
  extraHeaders?: Record<string, string>,
): IncomingMessage {
  const req = new EventEmitter() as EventEmitter & IncomingMessage;
  req.method = method;
  req.url = url;
  Object.defineProperty(req, 'socket', { value: { encrypted: true } });
  req.headers = {
    host: 'mcp.example.com',
    ...(body !== undefined ? { 'content-type': contentType } : {}),
    ...extraHeaders,
  };
  queueMicrotask(() => {
    if (body !== undefined) {
      req.emit('data', Buffer.from(body, 'utf8'));
    }
    req.emit('end');
  });
  return req;
}

/** RFC 7591 JSON registration request for one redirect URI. */
export function registerReq(redirectUri: string): IncomingMessage {
  return mockReq(
    'POST',
    '/oauth/register',
    JSON.stringify({ redirect_uris: [redirectUri] }),
    'application/json',
  );
}

export function setCookies(res: MockResponse): string[] {
  const raw = res.headers['Set-Cookie'];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

/** `Cookie` request header for every cookie the response set (cleared ones excluded). */
export function cookieHeaderFrom(res: MockResponse): string {
  return setCookies(res)
    .map((cookie) => cookie.split(';')[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

export function consentIdFrom(html: string): string | undefined {
  return /name="consent_id" value="([^"]+)"/.exec(html)?.[1];
}

export interface AuthorizeOutcome {
  /** Final authorize response: a 302 to Lightdash on success, else the error response. */
  res: MockResponse;
  /** Broker state sent to Lightdash, when the flow reached Lightdash. */
  brokerState?: string;
  /** Cookie header carrying the browser binding for the callback. */
  authCookie: string;
}

/**
 * GET /oauth/authorize, then approve the consent page from the same browser when one is
 * shown (an invalid request returns its error without a page).
 */
export async function authorizeAndApprove(
  broker: OAuthBroker,
  authorizeUrl: string,
  options: { decision?: 'approve' | 'deny'; origin?: string } = {},
): Promise<AuthorizeOutcome> {
  const getRes = mockRes();
  await broker.handle(mockReq('GET', authorizeUrl), getRes, AUTHORIZE_PATH);
  let finalRes = getRes;
  if (getRes.statusCode === 200 && typeof getRes.body === 'string') {
    const consentId = consentIdFrom(getRes.text);
    if (!consentId) throw new Error('consent page without consent_id');
    finalRes = mockRes();
    await broker.handle(
      mockReq(
        'POST',
        AUTHORIZE_PATH,
        `consent_id=${encodeURIComponent(consentId)}&decision=${options.decision ?? 'approve'}`,
        FORM_CONTENT_TYPE,
        { cookie: cookieHeaderFrom(getRes), origin: options.origin ?? TEST_ISSUER_ORIGIN },
      ),
      finalRes,
      AUTHORIZE_PATH,
    );
  }
  const location = finalRes.headers.Location;
  const brokerState =
    finalRes.statusCode === 302 && typeof location === 'string'
      ? (new URL(location).searchParams.get('state') ?? undefined)
      : undefined;
  return { res: finalRes, brokerState, authCookie: cookieHeaderFrom(finalRes) };
}

/** GET /oauth/callback from the approving browser. */
export async function completeCallback(
  broker: OAuthBroker,
  outcome: { brokerState?: string; authCookie: string },
  query = 'code=upstream-code',
): Promise<MockResponse> {
  const res = mockRes();
  await broker.handle(
    mockReq(
      'GET',
      `/oauth/callback?${query}&state=${encodeURIComponent(outcome.brokerState ?? '')}`,
      undefined,
      undefined,
      { cookie: outcome.authCookie },
    ),
    res,
    '/oauth/callback',
  );
  return res;
}

/** A real `Response` for stubbed upstream token calls (fresh body per call). */
export function upstreamResponse(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}
