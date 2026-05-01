// Short-lived JWT participant tokens (mirrors AWS IVS Stages CreateParticipantToken).
// RS256 with rotating keypair from src/auth/keys.js. JWKS published at /.well-known/jwks.json.

const jwt = require('jsonwebtoken');
const { activeKey, allPublicKeys } = require('./keys');

// Defensive metric require: cluster-metrics is wired into prom-client at
// process boot; if it isn't loadable yet (test entrypoints with poisoned
// require cache), degrade to no-op stubs so sign/verify never throw on a
// metric write.
let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../observability/cluster-metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}

function sign({ arn, role, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (role !== 'publisher' && role !== 'subscriber') throw new Error('invalid role');
  const k = activeKey();
  const tok = jwt.sign({ arn, role }, k.privateKey, {
    algorithm: 'RS256',
    expiresIn: ttlSeconds,
    keyid: k.kid
  });
  const m = metrics();
  if (m && typeof m.incJwtSigned === 'function') {
    try { m.incJwtSigned('RS256'); } catch (_) {}
  }
  return tok;
}

function decodeHeader(token) {
  const seg = (token || '').split('.')[0];
  if (!seg) return null;
  try {
    const json = Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (_) { return null; }
}

function verify(token) {
  const header = decodeHeader(token) || {};
  const keys = allPublicKeys();
  const ordered = [];
  if (header.kid) {
    const match = keys.find((k) => k.kid === header.kid);
    if (match) ordered.push(match);
  }
  for (const k of keys) if (!ordered.includes(k)) ordered.push(k);

  let lastErr;
  for (const k of ordered) {
    try {
      const decoded = jwt.verify(token, k.publicKey, { algorithms: ['RS256'] });
      const m = metrics();
      if (m && typeof m.incJwtVerified === 'function') {
        try { m.incJwtVerified('RS256', 'ok'); } catch (_) {}
      }
      return { arn: decoded.arn, role: decoded.role, exp: decoded.exp, kid: k.kid };
    } catch (e) { lastErr = e; }
  }
  const m = metrics();
  if (m && typeof m.incJwtVerified === 'function') {
    try { m.incJwtVerified('RS256', 'fail'); } catch (_) {}
  }
  throw lastErr || new Error('no valid key');
}

module.exports = { sign, verify };
