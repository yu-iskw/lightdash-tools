/**
 * Broker consent page and browser-binding cookies (RFC §7.2, ADR-0040).
 *
 * The page is server-rendered with no scripts or third-party resources. Every untrusted
 * value is HTML-escaped. Two distinct cookie families exist:
 * - `__Host-ldmcp-consent-<tag>` is set with the page and proves the approving POST came
 *   from the browser that loaded it. It cannot satisfy callback validation.
 * - `__Host-ldmcp-auth-<tag>` is set only after approval and binds the Lightdash callback
 *   to that browser.
 * `<tag>` is derived from the flow's own random id, so concurrent tabs do not overwrite
 * each other's cookies.
 */

import { randomBytes } from 'node:crypto';

import { timingSafeEqualString } from '../../transports/http-response.js';
import { hashToken as sha256Hex } from '../token-hash.js';

import type { IncomingMessage, ServerResponse } from 'node:http';

const CONSENT_COOKIE_PREFIX = '__Host-ldmcp-consent-';
const AUTH_COOKIE_PREFIX = '__Host-ldmcp-auth-';
const COOKIE_TAG_HEX = 16;
const COOKIE_MAX_AGE_SECONDS = 10 * 60;

export type CookieKind = 'auth' | 'consent';

export interface BrowserBinding {
  /** Cookie value to send to the browser. */
  value: string;
  /** SHA-256 hex digest stored server-side. */
  digest: string;
}

/** New random cookie value plus the digest to store with the flow record. */
export function newBrowserBinding(): BrowserBinding {
  const value = randomBytes(32).toString('base64url');
  return { value, digest: sha256Hex(value) };
}

function cookieName(kind: CookieKind, flowId: string): string {
  const prefix = kind === 'auth' ? AUTH_COOKIE_PREFIX : CONSENT_COOKIE_PREFIX;
  return `${prefix}${sha256Hex(`${kind}:${flowId}`).slice(0, COOKIE_TAG_HEX)}`;
}

/** Host-only, Secure, HttpOnly, SameSite=Lax, Path=/ flow cookie. */
function flowCookie(kind: CookieKind, flowId: string, value: string, maxAge: number): string {
  return `${cookieName(kind, flowId)}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** `Set-Cookie` value for a flow cookie. */
export function setFlowCookie(kind: CookieKind, flowId: string, value: string): string {
  return flowCookie(kind, flowId, value, COOKIE_MAX_AGE_SECONDS);
}

/** `Set-Cookie` value that deletes a flow cookie. */
export function clearFlowCookie(kind: CookieKind, flowId: string): string {
  return flowCookie(kind, flowId, '', 0);
}

function readCookies(req: IncomingMessage): Map<string, string[]> {
  const header = req.headers.cookie;
  const cookies = new Map<string, string[]>();
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    cookies.set(name, [...(cookies.get(name) ?? []), value]);
  }
  return cookies;
}

/**
 * True when the request carries exactly one flow cookie whose digest matches `digest`.
 * Duplicate cookies with the same name are rejected rather than guessed between.
 */
export function flowCookieMatches(
  req: IncomingMessage,
  kind: CookieKind,
  flowId: string,
  digest: string,
): boolean {
  const values = readCookies(req).get(cookieName(kind, flowId));
  if (values?.length !== 1 || values[0]!.length === 0) return false;
  return timingSafeEqualString(sha256Hex(values[0]!), digest);
}

/**
 * Cross-site POST defence in addition to SameSite=Lax: an `Origin` header, when present,
 * must be the issuer origin; a browser-reported `Sec-Fetch-Site` must not be cross-site.
 *
 * The consent page uses `Referrer-Policy: same-origin` (not `no-referrer`) because the Fetch
 * spec sends `Origin: null` under `no-referrer`; with `same-origin` the page's own form
 * carries the real origin and a cross-origin form still gets `null`, which fails here.
 */
export function isSameOriginPost(req: IncomingMessage, issuerOrigin: string): boolean {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== issuerOrigin) return false;
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

const HTML_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
]);

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES.get(char) ?? char);
}

export interface ConsentPageInput {
  consentId: string;
  formAction: string;
  client: { clientId: string; registeredName?: string };
  redirectUri: string;
  lightdashUrl: string;
  resource: string;
  /** Present when refresh is enabled: absolute session cap in seconds. */
  maxSessionSeconds?: number;
}

function describeSession(maxSessionSeconds: number | undefined): string {
  if (maxSessionSeconds === undefined) {
    return 'Access lasts until the Lightdash access token expires. You will then sign in again.';
  }
  const days = Math.floor(maxSessionSeconds / 86_400);
  const hours = Math.floor(maxSessionSeconds / 3600);
  const span =
    days >= 1 ? `${days} day${days === 1 ? '' : 's'}` : `${hours} hour${hours === 1 ? '' : 's'}`;
  return `The application can stay signed in by refreshing access for up to ${span}.`;
}

function isHttpsRedirect(redirectUri: string): boolean {
  try {
    return new URL(redirectUri).protocol === 'https:';
  } catch {
    return false;
  }
}

function redirectDestination(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.host === '' ? url.protocol : `${url.protocol}//${url.host}`;
  } catch {
    return redirectUri;
  }
}

/** Renders the consent page. All dynamic values are escaped. */
export function renderConsentPage(input: ConsentPageInput, nonce: string): string {
  const name = input.client.registeredName;
  const clientLine = name
    ? `<strong>${escapeHtml(name)}</strong> <span class="tag">administrator-registered client</span>`
    : '<strong>An unverified application</strong> <span class="tag warn">self-registered; its name cannot be verified</span>';
  // A public client id is not a secret. Only an https redirect ties the response to a
  // named origin; any local process can claim a loopback port or a custom scheme.
  const localWarning = isHttpsRedirect(input.redirectUri)
    ? ''
    : '<p class="local">This response goes to an application on your device. The server cannot verify which local application that is. Approve only if you started this connection just now.</p>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>Allow access to Lightdash?</title>
<style nonce="${escapeHtml(nonce)}">
body{font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#1f2328;line-height:1.5}
h1{font-size:1.4rem}dl{margin:1.5rem 0}dt{font-weight:600;margin-top:.75rem}dd{margin:0;word-break:break-all}
code{background:#f3f4f6;padding:.1rem .3rem;border-radius:4px}
.tag{font-size:.8rem;padding:.1rem .4rem;border-radius:4px;background:#f3f4f6}.warn{background:#fef3c7}
.local{background:#fef3c7;padding:.5rem .75rem;border-radius:6px}
.actions{display:flex;gap:.75rem;margin-top:2rem}button{font-size:1rem;padding:.5rem 1.25rem;border-radius:6px;border:1px solid #d0d7de;cursor:pointer}
button[value=approve]{background:#1f6feb;color:#fff;border-color:#1f6feb}
.note{color:#59636e;font-size:.9rem}
</style>
</head>
<body>
<h1>Allow access to Lightdash?</h1>
<p>${clientLine} wants to use your Lightdash account through this MCP server.</p>
${localWarning}
<dl>
<dt>Access will be sent to</dt>
<dd><code>${escapeHtml(input.redirectUri)}</code> (${escapeHtml(redirectDestination(input.redirectUri))})</dd>
<dt>Lightdash instance</dt>
<dd><code>${escapeHtml(input.lightdashUrl)}</code></dd>
<dt>MCP endpoint</dt>
<dd><code>${escapeHtml(input.resource)}</code></dd>
<dt>Permissions</dt>
<dd>The application acts as you, with your own Lightdash permissions. This server does not narrow them further.</dd>
<dt>Session</dt>
<dd>${escapeHtml(describeSession(input.maxSessionSeconds))}</dd>
</dl>
<p class="note">Only approve if you just started this sign-in from your own MCP client. After you approve, Lightdash asks you to sign in.</p>
<form method="post" action="${escapeHtml(input.formAction)}">
<input type="hidden" name="consent_id" value="${escapeHtml(input.consentId)}">
<div class="actions">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>
</body>
</html>`;
}

/**
 * Headers for any broker HTML response (consent page or error page). `no-store` is set for
 * every broker route by `createOAuthBroker`. The consent page overrides `Referrer-Policy`.
 */
function htmlHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  render: (nonce: string) => string,
  extra: Record<string, string[] | string> = {},
): void {
  const nonce = randomBytes(16).toString('base64url');
  res.writeHead(status, { ...htmlHeaders(nonce), ...extra }).end(render(nonce));
}

/** Plain error page for browser-facing failures that must not redirect. */
export function renderErrorPage(message: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Sign-in could not continue</title>
<style nonce="${escapeHtml(nonce)}">body{font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem}</style>
</head><body><h1>Sign-in could not continue</h1><p>${escapeHtml(message)}</p>
<p>Return to your MCP client and start the sign-in again.</p></body></html>`;
}
