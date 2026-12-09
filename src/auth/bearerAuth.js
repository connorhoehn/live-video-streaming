// Unified Bearer auth — accepts streamKey and/or JWT participant (stage) token.
// Chat tokens are never accepted here (see verifyAny).
// Sets req.channel + req.authMode='streamKey', or req.token + req.authMode='jwt'.
// JWT verification: RS256 (via participantTokens.verify); HS256 fallback only
// when JWT_SECRET is set AND LVS_JWT_HS256_ALLOWED=true (default false).
//
// Wave 7 HS256 deprecation gate:
//   LVS_JWT_HS256_ALLOWED unset/false → HS256 tokens are rejected outright.
//   LVS_JWT_HS256_ALLOWED=true        → HS256 tokens accepted; counter
//     lvs_auth_hs256_acceptance_total{caller,iss} incremented + a
//     rate-limited deprecation warning emitted (once per minute per
//     (caller, iss) tuple).

const jwt = require('jsonwebtoken');
const { verify, assertTokenType, TOKEN_TYPES } = require('./participantTokens');
const { insecureDevMode } = require('../config/insecureDev');
const log = require('../log').child({ subsystem: 'bearer-auth' });
const { safeEqual } = require('./safeEqual');

let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../observability/cluster-metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}

// Rate-limit: one deprecation warning per (caller, iss) tuple per minute.
// Map key → last-warned timestamp (ms).
const _hs256WarnedAt = new Map();
const _HS256_WARN_INTERVAL_MS = 60_000;

function _hs256Accepted(decoded) {
  // decoded comes from jwt.verify — iss and sub are standard JWT claims;
  // we use iss as the canonical "who issued this" identifier. Fall back to
  // sub, then 'unknown'.
  const iss = (decoded && typeof decoded.iss === 'string' && decoded.iss) || 'unknown';
  const caller = iss; // use iss as the caller label too (best we have without out-of-band metadata)

  // Increment the counter unconditionally.
  const m = metrics();
  if (m && typeof m.incHs256Acceptance === 'function') {
    try { m.incHs256Acceptance({ caller, iss }); } catch (_) {}
  }

  // Rate-limited deprecation warning.
  const key = `${caller}\x00${iss}`;
  const now = Date.now();
  const last = _hs256WarnedAt.get(key) || 0;
  if (now - last >= _HS256_WARN_INTERVAL_MS) {
    _hs256WarnedAt.set(key, now);
    log.warn('HS256 token accepted — caller must migrate to RS256/JWKS (set LVS_JWT_HS256_ALLOWED=false to enforce)', { caller, iss });
  }
}

/**
 * Verify a *stage* (participant) token: RS256, or HS256 behind the flag, or
 * the ADMIN_TOKEN wildcard under INSECURE_DEV_MODE. Chat tokens and anything
 * else that is not a stage token are refused (err.code TOKEN_TYPE_MISMATCH /
 * TOKEN_TYPE_UNKNOWN), so every caller — bearerAuth, channelAuth, the stage
 * WebSocket, ICE-server identity — only ever sees a token with a media role.
 */
function verifyAny(tok) {
  // Local-dev escape hatch (hub#1287): when the bearer matches ADMIN_TOKEN,
  // treat it as a wildcard token good for any arn. This bypasses the JWT
  // RS256 keypair check entirely, which on this codepath is ephemeral per
  // pod restart (src/auth/keys.js generateEphemeral) — every SFU pod cycle
  // invalidates every previously-issued stage token, and the
  // realtime-modules useLVSHangout stage-ws then immediately 401s. With
  // ADMIN_TOKEN configured (env-gated; defaults unset in prod), the
  // frontend can pass the admin secret through as the stage token and the
  // local-dev hangout flow survives SFU restarts. Callers downstream that
  // enforce per-arn scoping accept the literal '*' as a wildcard match
  // (see middleware below + stageWsServer.js).
  //
  // Allowed only under INSECURE_DEV_MODE=true (security review round 2, 2026-11-07): a stage
  // token is a per-call participant credential, and the shared operator
  // secret must not stand in for one there. HTTP routes still accept the
  // admin token as an operator credential (see the middleware below).
  if (process.env.ADMIN_TOKEN && safeEqual(tok, process.env.ADMIN_TOKEN)) {
    if (!insecureDevMode()) {
      throw new Error('ADMIN_TOKEN is not a stage token outside INSECURE_DEV_MODE');
    }
    return { arn: '*', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 };
  }
  try { return verify(tok, { tokenType: TOKEN_TYPES.STAGE }); } catch (e) {
    // A genuine RS256 token of the wrong type is final: do not retry it as
    // HS256.
    if (e && (e.code === 'TOKEN_TYPE_MISMATCH' || e.code === 'TOKEN_TYPE_UNKNOWN')) throw e;
    const secret = process.env.JWT_SECRET;
    if (!secret) throw e;

    // Wave 7 — gate: reject HS256 when the flag is explicitly disabled.
    // flags.js reads env at require-time; re-require so tests that mutate
    // process.env and bust the cache see the updated value.
    let hs256Allowed = false;
    try {
      // Bust the flags cache so env-mutation tests see the new value.
      const flagsPath = require.resolve('../config/flags');
      delete require.cache[flagsPath];
      hs256Allowed = require('../config/flags').LVS_JWT_HS256_ALLOWED;
    } catch (_) { /* flags module absent in stubbed test environments — stay closed */ }

    if (!hs256Allowed) {
      log.warn('HS256 path disabled — caller must migrate to RS256/JWKS');
      throw new Error('HS256 path disabled — caller must migrate to RS256/JWKS');
    }

    try {
      const decoded = jwt.verify(tok, secret, { algorithms: ['HS256'] });
      const tokenType = assertTokenType(decoded, TOKEN_TYPES.STAGE);
      const m = metrics();
      if (m && typeof m.incJwtVerified === 'function') {
        try { m.incJwtVerified('HS256', 'ok'); } catch (_) {}
      }
      _hs256Accepted(decoded);
      return { arn: decoded.arn, role: decoded.role, exp: decoded.exp, tokenType };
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
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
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

      // The admin token is an operator credential on every bearerAuth route,
      // in production too (platform-api mints playback tokens with it).
      if (allowJwt && process.env.ADMIN_TOKEN && safeEqual(tok, process.env.ADMIN_TOKEN)) {
        req.token = { arn: '*', role: 'admin' };
        req.authMode = 'admin';
        return next();
      }

      if (allowJwt) {
        try {
          const decoded = verifyAny(tok);
          // arn==='*' is the ADMIN_TOKEN wildcard (see verifyAny header).
          // role==='admin' bypasses the per-route requireRole gate too.
          const arnOk = decoded.arn === '*' || decoded.arn === arn;
          const roleOk = !requireRole || decoded.role === requireRole || decoded.role === 'admin';
          if (arnOk && roleOk) {
            req.token = decoded;
            req.authMode = decoded.arn === '*' ? 'admin' : 'jwt';
            return next();
          }
        } catch (_) { /* fall through to 403 */ }
      }

      return res.status(403).json({ error: 'invalid credentials' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  };

// Exported for non-middleware consumers (e.g. stage WS upgrade handler).
module.exports.verifyAny = verifyAny;
