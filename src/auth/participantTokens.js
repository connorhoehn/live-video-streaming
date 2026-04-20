// Short-lived JWT participant tokens (mirrors AWS IVS Stages CreateParticipantToken).
// RS256 with rotating keypair from src/auth/keys.js. JWKS published at /.well-known/jwks.json.

const jwt = require('jsonwebtoken');
const { activeKey, allPublicKeys } = require('./keys');

function sign({ arn, role, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (role !== 'publisher' && role !== 'subscriber') throw new Error('invalid role');
  const k = activeKey();
  return jwt.sign({ arn, role }, k.privateKey, {
    algorithm: 'RS256',
    expiresIn: ttlSeconds,
    keyid: k.kid
  });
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
      return { arn: decoded.arn, role: decoded.role, exp: decoded.exp, kid: k.kid };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('no valid key');
}

module.exports = { sign, verify };
