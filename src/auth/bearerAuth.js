// Unified Bearer auth — accepts streamKey and/or JWT participant token.
// Sets req.channel + req.authMode='streamKey', or req.token + req.authMode='jwt'.
// JWT verification: RS256 (via participantTokens.verify); HS256 fallback when JWT_SECRET is set.

const jwt = require('jsonwebtoken');
const { verify } = require('./participantTokens');

let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../observability/cluster-metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}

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
  if (process.env.ADMIN_TOKEN && tok === process.env.ADMIN_TOKEN) {
    return { arn: '*', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 };
  }
  try { return verify(tok); } catch (e) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw e;
    try {
      const decoded = jwt.verify(tok, secret, { algorithms: ['HS256'] });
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
