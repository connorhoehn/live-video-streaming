// JWT body decoder helpers. Mirrors realtime-modules/client/video/lib/jwt.ts
// for drop-in compatibility. Could re-export `decodeJwtClaims` from
// @connorhoehn/lvs-client/src/jwt.js, but consumers import named symbols
// (`decodeJwt`, `decodeArn`, `jwtSecondsRemaining`) so we expose those
// directly here with identical semantics.

export function decodeJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const body = parts[1];
    const padded = body + '='.repeat((4 - (body.length % 4)) % 4);
    const url2b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(url2b64);
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Extract the channel ARN from a participant token. Tries `arn` first
 * (LVS convention), then `channelArn` (platform-api alternate).
 */
export function decodeArn(token) {
  const claims = decodeJwt(token);
  if (!claims) return null;
  if (typeof claims.arn === 'string' && claims.arn.length > 0) return claims.arn;
  if (typeof claims.channelArn === 'string' && claims.channelArn.length > 0) return claims.channelArn;
  return null;
}

/**
 * Return seconds remaining until the JWT `exp` claim. Negative when
 * already expired. Infinity if the token has no `exp` (unbounded).
 * null on parse failure (treat as expired by the caller).
 */
export function jwtSecondsRemaining(token, now = new Date()) {
  const claims = decodeJwt(token);
  if (!claims) return null;
  if (typeof claims.exp !== 'number') return Infinity;
  return claims.exp - Math.floor(now.getTime() / 1000);
}
