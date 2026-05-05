// Unified Bearer auth — accepts streamKey and/or JWT participant token.
// Sets req.channel + req.authMode='streamKey', or req.token + req.authMode='jwt'.
// JWT verification: RS256 (via participantTokens.verify); HS256 fallback when JWT_SECRET is set.
// RS256 JWKS discovery: when JWKS_URL is set, fetches remote JWKS and verifies RS256 tokens
// against the fetched public keys. Includes token expiry validation.

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { verify } = require('./participantTokens');

let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../observability/cluster-metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}

// ── JWKS cache ───────────────────────────────────────────────────────────────
// Fetches and caches JWKS from JWKS_URL with a 5-minute TTL.
let _jwksCache = null;
let _jwksCacheTime = 0;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

async function fetchJwks() {
  const url = process.env.JWKS_URL;
  if (!url) return null;

  const now = Date.now();
  if (_jwksCache && (now - _jwksCacheTime) < JWKS_CACHE_TTL_MS) {
    return _jwksCache;
  }

  // Dynamic import for node-fetch (ESM module)
  let fetchFn;
  try {
    fetchFn = (await import('node-fetch')).default;
  } catch (_) {
    // Fallback to global fetch if available (Node 18+)
    if (typeof globalThis.fetch === 'function') {
      fetchFn = globalThis.fetch;
    } else {
      return null;
    }
  }

  try {
    const resp = await fetchFn(url, { timeout: 5000 });
    if (!resp.ok) return _jwksCache || null;
    const body = await resp.json();
    if (!body || !Array.isArray(body.keys)) return _jwksCache || null;
    _jwksCache = body.keys;
    _jwksCacheTime = now;
    return _jwksCache;
  } catch (_) {
    // On network error, use stale cache if available
    return _jwksCache || null;
  }
}

function jwkToPem(jwk) {
  const keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  return keyObject.export({ type: 'spki', format: 'pem' });
}

async function verifyWithJwks(tok) {
  const keys = await fetchJwks();
  if (!keys || keys.length === 0) return null;

  // Decode header to find kid
  const headerSeg = tok.split('.')[0];
  if (!headerSeg) return null;
  let header;
  try {
    header = JSON.parse(Buffer.from(headerSeg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (_) { return null; }

  // Filter keys by kid if present, otherwise try all RS256 keys
  let candidates = keys.filter(k => k.kty === 'RSA' && (k.use === 'sig' || !k.use));
  if (header.kid) {
    const exact = candidates.filter(k => k.kid === header.kid);
    if (exact.length) candidates = exact;
  }

  for (const jwk of candidates) {
    try {
      const pem = jwkToPem(jwk);
      const decoded = jwt.verify(tok, pem, { algorithms: ['RS256'] });
      const m = metrics();
      if (m && typeof m.incJwtVerified === 'function') {
        try { m.incJwtVerified('RS256-jwks', 'ok'); } catch (_) {}
      }
      return { arn: decoded.arn, role: decoded.role, exp: decoded.exp };
    } catch (_) { continue; }
  }
  return null;
}

// ── Token verification chain ─────────────────────────────────────────────────

async function verifyAny(tok) {
  // 1. Try local RS256 keys (participantTokens.verify)
  try {
    const result = verify(tok);
    // Explicit expiry check (jsonwebtoken does this, but be defensive)
    if (result.exp && result.exp < Math.floor(Date.now() / 1000)) {
      throw new Error('token expired');
    }
    return result;
  } catch (localErr) {
    // 2. Try JWKS endpoint if configured
    if (process.env.JWKS_URL) {
      const jwksResult = await verifyWithJwks(tok);
      if (jwksResult) {
        // Expiry check
        if (jwksResult.exp && jwksResult.exp < Math.floor(Date.now() / 1000)) {
          throw new Error('token expired');
        }
        return jwksResult;
      }
    }

    // 3. HS256 fallback when JWT_SECRET is set
    const secret = process.env.JWT_SECRET;
    if (!secret) throw localErr;
    try {
      const decoded = jwt.verify(tok, secret, { algorithms: ['HS256'] });
      if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) {
        throw new Error('token expired');
      }
      const m = metrics();
      if (m && typeof m.incJwtVerified === 'function') {
        try { m.incJwtVerified('HS256', 'ok'); } catch (_) {}
      }
      return { arn: decoded.arn, role: decoded.role, exp: decoded.exp };
    } catch (hsErr) {
      const m = metrics();
      if (m && typeof m.incJwtVerified === 'function') {
        try { m.incJwtVerified('HS256', 'fail'); } catch (_) {}
      }
      throw hsErr;
    }
  }
}

module.exports = (channelStore) => ({ allowStreamKey, allowJwt, requireRole } = {}) =>
  async (req, res, next) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (!m) return res.status(401).json({ error: 'missing bearer token' });
      const tok = m[1].trim();

      if (allowStreamKey) {
        const ch = await channelStore.resolveByKey(tok);
        if (ch && ch.arn === arn) {
          req.channel = ch;
          req.authMode = 'streamKey';
          return next();
        }
      }

      if (allowJwt) {
        try {
          const decoded = await verifyAny(tok);
          if (decoded.arn === arn && (!requireRole || decoded.role === requireRole)) {
            req.token = decoded;
            req.authMode = 'jwt';
            return next();
          }
        } catch (_) { /* fall through to 403 */ }
      }

      return res.status(403).json({ error: 'invalid credentials' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  };

// Exported for testing
module.exports._resetJwksCache = () => { _jwksCache = null; _jwksCacheTime = 0; };
