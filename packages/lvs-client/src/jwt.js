/**
 * Best-effort JWT payload decode. Returns the claims object, or null if the
 * token is malformed. No signature verification — only used to read claims
 * the SDK needs at connect time (channel ARN, participant id).
 */
export function decodeJwtClaims(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '==='.slice((b64.length + 3) % 4);
    const json = (typeof atob === 'function')
      ? atob(padded)
      : Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (_e) {
    return null;
  }
}
