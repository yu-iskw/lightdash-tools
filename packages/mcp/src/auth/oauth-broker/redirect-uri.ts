import { isLocalHttpOrigin } from '../../config/normalize-url.js';

const MAX_REDIRECT_URI_LENGTH = 2048;

/**
 * Native-client schemes that predate RFC 8252's reverse-domain rule and are accepted by
 * name. Add one only after checking the client's real redirect URI.
 */
const COMPAT_PRIVATE_SCHEMES: ReadonlySet<string> = new Set(['cursor:']);

const SCHEME_LABEL_RE = /^[a-z0-9-]+$/;

/** RFC 8252 §7.1 private-use scheme: a reverse domain name such as `com.example.app:`. */
function isReverseDomainScheme(scheme: string): boolean {
  const labels = scheme.slice(0, -1).split('.');
  return (
    labels.length >= 2 &&
    /^[a-z]/.test(labels[0]!) &&
    labels.every((label) => SCHEME_LABEL_RE.test(label))
  );
}

/**
 * True for an acceptable public-client redirect URI (allowlist, RFC 6749 §3.1.2, RFC 8252):
 * - `https:`;
 * - `http:` on loopback only (`localhost`, `127.0.0.1`, `[::1]`);
 * - a reverse-domain private-use scheme (`com.example.app:/cb`), or a listed compatibility
 *   scheme (`cursor://…`).
 * Everything else is refused, including `javascript:`, `data:`, `mailto:` and `tel:`.
 * Fragments, userinfo and oversized values are refused too.
 */
export function isAllowedClientRedirectUri(redirectUri: string): boolean {
  if (redirectUri.length === 0 || redirectUri.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.hash !== '' || redirectUri.includes('#')) return false;
  if (url.username !== '' || url.password !== '') return false;
  const scheme = url.protocol.toLowerCase();
  if (scheme === 'https:') return url.hostname !== '';
  if (scheme === 'http:') return isLocalHttpOrigin(redirectUri);
  return COMPAT_PRIVATE_SCHEMES.has(scheme) || isReverseDomainScheme(scheme);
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
