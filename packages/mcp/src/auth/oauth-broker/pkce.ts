import { createHash } from 'node:crypto';

import { timingSafeEqualString } from '../../transports/http-response.js';

/** RFC 7636 §4.2 S256 code challenge for a verifier. */
export function s256Challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

/** Verifies S256 PKCE code_verifier against stored challenge (PLAIN is not supported). */
export function verifyPkce(
  codeVerifier: string | undefined,
  codeChallenge: string,
  codeChallengeMethod: string,
): boolean {
  if (!codeVerifier) {
    return false;
  }

  // AS metadata advertises S256 only — reject PLAIN and unknown methods.
  if (codeChallengeMethod.toUpperCase() !== 'S256') {
    return false;
  }

  return timingSafeEqualString(s256Challenge(codeVerifier), codeChallenge);
}
