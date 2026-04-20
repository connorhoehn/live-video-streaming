// Short-lived JWT participant tokens (mirrors AWS IVS Stages CreateParticipantToken).
// HS256, secret from env JWT_SECRET.

const jwt = require('jsonwebtoken');

const DEFAULT_SECRET = 'dev-secret-change-me';
let warned = false;

function getSecret() {
  const s = process.env.JWT_SECRET;
  if (!s) {
    if (!warned) {
      console.warn('[auth] JWT_SECRET not set — using insecure default');
      warned = true;
    }
    return DEFAULT_SECRET;
  }
  return s;
}

function sign({ arn, role, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (role !== 'publisher' && role !== 'subscriber') throw new Error('invalid role');
  return jwt.sign({ arn, role }, getSecret(), { algorithm: 'HS256', expiresIn: ttlSeconds });
}

function verify(token) {
  const decoded = jwt.verify(token, getSecret(), { algorithms: ['HS256'] });
  return { arn: decoded.arn, role: decoded.role, exp: decoded.exp };
}

module.exports = { sign, verify };
