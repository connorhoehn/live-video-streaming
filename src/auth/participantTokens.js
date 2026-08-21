// Short-lived JWT participant tokens (mirrors AWS IVS Stages CreateParticipantToken).
// RS256 with rotating keypair from src/auth/keys.js. JWKS published at /.well-known/jwks.json.

const jwt = require('jsonwebtoken');
const { activeKey, allPublicKeys } = require('./keys');
const { deriveMemberId } = require('./memberId');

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

/**
 * Mint a participant token (mirrors AWS IVS Stages CreateParticipantToken).
 *
 * Wave 5 (lvs-react migration) added the canonical identifier claims:
 *
 *   - `sub` — userId (Cognito subject). Same across tabs, different per user.
 *   - `mid` — memberId = uuidv5(arn#userId). Same across tabs of the same
 *     user within a session; different per (session, user). Deterministic.
 *
 * Backward-compat: the legacy `participantId` claim is preserved (set to
 *   the memberId when userId is known, otherwise to the caller-supplied
 *   participantId). The combined participantId-and-mid-aliased shape
 *   keeps every shim/realtime-modules client working — they read
 *   participantId, see a stable per-tab key. Wave 7 deletes the alias.
 *
 * @param {object} opts
 * @param {string} opts.arn        channel ARN (becomes JWT `arn` claim)
 * @param {string} opts.role       'publisher' | 'subscriber'
 * @param {string} [opts.userId]   Cognito sub or equivalent identity (new in Wave 5)
 * @param {string} [opts.participantId]  caller-supplied legacy participantId; falls back to derived mid
 * @param {number} [opts.ttlSeconds=3600]
 */
function sign({ arn, role, userId, participantId, displayName, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (role !== 'publisher' && role !== 'subscriber') throw new Error('invalid role');
  // NOTE: an earlier LVS_ISSUE_ADMIN_TOKEN escape hatch lived here —
  // returning the literal ADMIN_TOKEN as the participant token. That
  // broke lvs-react v0.3.0 which depends on `decodeArn(stageToken)` to
  // pull the arn out of the JWT payload. The admin token isn't a JWT,
  // so `decodeArn("admin") === null` and `useLVSHangout` short-circuits
  // before the connect effect runs (no `[lvs]` logs, no fetched ICE,
  // spinner stuck on "Connecting…"). Always mint a proper JWT here;
  // the `verifyAny` wildcard-accept path in src/auth/bearerAuth.js
  // stays in place for admin-RPC use cases that don't hit lvs-react.
  const k = activeKey();

  // Derive memberId when userId is known. Falls back to caller-supplied
  // participantId for legacy callers (gateway VNL flow still passes
  // participantId without userId during Wave 5's compat window).
  const mid = userId ? deriveMemberId(arn, userId) : null;
  const legacyPid = participantId ? String(participantId) : (mid || null);

  const claims = { arn, role };
  if (userId) claims.sub = String(userId);
  if (mid) claims.mid = mid;
  // participantId stays as the load-bearing per-tab key for legacy clients
  // (web-broadcast-shim, realtime-modules-v0.11.1). Set to memberId when
  // available so the legacy code path lines up with the Wave 6+ shape.
  if (legacyPid) claims.participantId = legacyPid;
  // F4 (2026-08-21): carry the human display name in the claim so the
  // WHIP handler can attribute producers by NAME, not just id — remote
  // tiles rendered raw memberId UUIDs because no server hop ever knew
  // the name. Bounded to keep token size sane.
  if (typeof displayName === 'string' && displayName.trim()) {
    claims.displayName = displayName.trim().slice(0, 80);
  }

  const tok = jwt.sign(claims, k.privateKey, {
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

const CHAT_CAPABILITIES = new Set(['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER', 'VIEW_MESSAGES']);

/**
 * IVS-Chat-shaped token (mirrors AWS `CreateChatTokenCommand`).
 *
 * @param {object} opts
 * @param {string} opts.arn - channel arn
 * @param {string} opts.userId - chat user id (becomes JWT `sub`)
 * @param {string[]} [opts.capabilities] - subset of SEND_MESSAGE,
 *   DELETE_MESSAGE, DISCONNECT_USER. VIEW_MESSAGES is implicit.
 * @param {object} [opts.attributes] - optional public-attributes blob.
 * @param {number} [opts.ttlSeconds=3600]
 */
function signChat({ arn, userId, capabilities = [], attributes, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (!userId) throw new Error('userId required');
  const caps = Array.from(new Set(['VIEW_MESSAGES', ...capabilities]))
    .filter((c) => CHAT_CAPABILITIES.has(c));
  const k = activeKey();
  const claims = { arn, sub: String(userId), capabilities: caps };
  if (attributes && typeof attributes === 'object') claims.attributes = attributes;
  const tok = jwt.sign(claims, k.privateKey, {
    algorithm: 'RS256',
    expiresIn: ttlSeconds,
    keyid: k.kid,
  });
  const m = metrics();
  if (m && typeof m.incJwtSigned === 'function') {
    try { m.incJwtSigned('RS256'); } catch (_) {}
  }
  return tok;
}

function hasCapability(payload, name) {
  if (!payload || !Array.isArray(payload.capabilities)) return false;
  return payload.capabilities.includes(name);
}

function hasChatCapability(payload) {
  if (!payload) return false;
  if (!Array.isArray(payload.capabilities)) return false;
  // Any chat-relevant capability flag is enough to permit the WS upgrade.
  // Capability-specific gates (SEND_MESSAGE, DELETE_MESSAGE, DISCONNECT_USER)
  // are enforced per-message inside chatWsServer.
  for (const c of payload.capabilities) {
    if (CHAT_CAPABILITIES.has(c)) return true;
  }
  return false;
}

function decodeHeader(token) {
  const seg = (token || '').split('.')[0];
  if (!seg) return null;
  try {
    const json = Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch (_) { return null; }
}

function verify(token, _opts) {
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
      // Pass through chat-shaped fields (sub, capabilities, attributes)
      // alongside the stage-shaped ones (role) — chatWsServer + admin
      // moderation paths read both.
      return {
        arn: decoded.arn,
        role: decoded.role,
        sub: decoded.sub,
        mid: decoded.mid,
        participantId: decoded.participantId,
        // F4: displayName must survive verification — this whitelist
        // silently dropped it, so req.token.displayName was always
        // undefined at the WHIP handler and producer.added never carried
        // a name even though the token did.
        ...(typeof decoded.displayName === 'string' && decoded.displayName
          ? { displayName: decoded.displayName }
          : {}),
        capabilities: Array.isArray(decoded.capabilities) ? decoded.capabilities.slice() : [],
        attributes: decoded.attributes || {},
        exp: decoded.exp,
        kid: k.kid,
      };
    } catch (e) { lastErr = e; }
  }
  const m = metrics();
  if (m && typeof m.incJwtVerified === 'function') {
    try { m.incJwtVerified('RS256', 'fail'); } catch (_) {}
  }
  throw lastErr || new Error('no valid key');
}

module.exports = {
  sign,
  signChat,
  verify,
  hasCapability,
  hasChatCapability,
  CHAT_CAPABILITIES,
};
