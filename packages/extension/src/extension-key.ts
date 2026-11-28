/**
 * Deterministic 2048-bit RSA SubjectPublicKeyInfo (DER, base64-encoded)
 * embedded in manifest.json `"key"` so unpacked builds resolve to a fixed
 * Chrome extension ID (`SELF_BUILT_EXTENSION_ID` in `@zed-browser-mcp/protocol`).
 */
export const MANIFEST_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnjdTEquaKoe/6iZxpLNaVmpzTyx9B86gfLRPnOJ+yiPACAIdloPn0lKeZS9/ewffSo2ML9vI2ppXtliZCHQWnApJ6yNk5u3H53J4qCFhvMohHt4agoA8dSKPtLnwM47WSB8xlf1jn6AjUifKrXxHNCfbYOZAVCqcgfwkLPK4z0pIFEvEhGf41WzA0Ai0zURlL3oly3lzOAx7RFQYzZ6rvI7c9pR+nnKi9b2J6VL4YiGE9ms/0orzIT1EwGp4My8fm860ozhid4bhfiD67vn4vq1IVGaXOhBYSiRnUtKovqGLKJiehNDFz9Ntf3gYEa/wexZCIJ3ONgQ01fwwVXm6SwIDAQAB";

export const EXPECTED_EXTENSION_ID = "hbhlphnojdoiahknodnpcadkmpanckmo" as const;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Derives Chrome's 32-character `a-p` extension ID from a base64-encoded
 * SPKI DER public key: SHA-256 digest, first 16 bytes mapped nibble-by-nibble
 * (`0..15` -> `'a'..'p'`).
 */
export async function deriveExtensionIdFromPublicKey(
  base64Spki: string,
): Promise<string> {
  const derBytes = base64ToBytes(base64Spki);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", derBytes);
  const hashBytes = new Uint8Array(digest);
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = hashBytes[i]!;
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}
