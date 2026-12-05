import { isLocalHttpOrigin } from '../../config/normalize-url.js';

/** Schemes that must never be used as OAuth redirect targets. */
const BLOCKED_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:']);
const MAX_REDIRECT_URI_LENGTH = 2048;

/**
 * True for an acceptable public-client redirect URI: https, loopback http, or a
 * non-dangerous native custom scheme (cursor://, vscode://, …). Fragments, userinfo
 * and oversized values are rejected (RFC 6749 §3.1.2, RFC 8252 §7).
 */
export function isAllowedClientRedirectUri(redirectUri: string): boolean {
  if (redirectUri.length === 0 || redirectUri.length > MAX_REDIRECT_URI_LENGTH) return false;
  try {
    const url = new URL(redirectUri);
    if (url.hash !== '' || redirectUri.includes('#')) return false;
    if (url.username !== '' || url.password !== '') return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:') return isLocalHttpOrigin(redirectUri);
    return !BLOCKED_REDIRECT_SCHEMES.has(url.protocol.toLowerCase());
  } catch {
    return false;
  }
}

/** Loopback IP literal redirect (RFC 8252 §7.3). `localhost` is deliberately excluded. */
function isLoopbackIpRedirect(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]');
}

/**
 * Exact redirect match, except that for a loopback IP literal registered by an operator
 * the port may differ (RFC 8252 §7.3: native apps pick an ephemeral port). Scheme, host,
 * path and query must still match exactly, and the actual URI is what gets recorded.
 */
export function redirectUriMatches(
  registered: string,
  actual: string,
  options: { allowLoopbackPortVariation: boolean },
): boolean {
  if (registered === actual) return true;
  if (!options.allowLoopbackPortVariation) return false;
  let a: URL;
  let b: URL;
  try {
    a = new URL(registered);
    b = new URL(actual);
  } catch {
    return false;
  }
  if (!isLoopbackIpRedirect(a) || !isLoopbackIpRedirect(b)) return false;
  return (
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search &&
    b.username === '' &&
    b.password === '' &&
    b.hash === ''
  );
}
