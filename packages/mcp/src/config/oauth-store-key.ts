const KEY_BYTES = 32;

/** Decodes a standard or URL-safe base64 32-byte store key. */
export function decodeStoreKey(encoded: string): Buffer {
  const trimmed = encoded.trim();
  const decoded = [Buffer.from(trimmed, 'base64'), Buffer.from(trimmed, 'base64url')];
  for (const key of decoded) {
    if (key.length !== KEY_BYTES) continue;
    if (trimmed === key.toString('base64') || trimmed === key.toString('base64url')) {
      return key;
    }
  }
  throw new Error('OAuth store key must be 32 bytes, base64-encoded');
}
