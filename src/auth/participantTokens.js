// Short-lived JWT participant tokens (mirrors AWS IVS Stages CreateParticipantToken).
// RS256 with rotating keypair from src/auth/keys.js. JWKS published at /.well-known/jwks.json.

const jwt = require('jsonwebtoken');
const { activeKey, allPublicKeys } = require('./keys');
const { deriveMemberId } = require('./memberId');
const { chatUserIdError } = require('../chat/chatLimits');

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

// Token types. Stage (participant) tokens and chat tokens are signed with the
// same key, so each carries `aud` naming its type plus `iss`, the same shape
// playback tokens use (src/auth/playbackAuth.js: aud 'playback').
const TOKEN_ISSUER = 'live-video-streaming';
const TOKEN_TYPE_STAGE = 'stage';
const TOKEN_TYPE_CHAT = 'chat';
const TOKEN_TYPES = Object.freeze({ STAGE: TOKEN_TYPE_STAGE, CHAT: TOKEN_TYPE_CHAT });
const STAGE_ROLES = new Set(['publisher', 'subscriber']);

// Participant token attributes: bounds and validation live in
// ./participantAttributes.js (no dependencies, so routes can use them
// without loading the signing keys).
const {
  validateAttributes, ATTRIBUTES_MAX_TOTAL_BYTES, ATTRIBUTE_KEY_MAX_BYTES, ATTRIBUTES_MAX_ENTRIES,
} = require('./participantAttributes');

function attributesError(message) {
  const err = new Error(message);
  err.code = 'INVALID_ATTRIBUTES';
  return err;
}

/**
 * Mint a participant token (mirrors AWS IVS Stages CreateParticipantToken).
 * Carries aud 'stage' and iss TOKEN_ISSUER.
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
 * @param {Record<string,string>} [opts.attributes]  see validateAttributes; a
 *   value outside the bounds throws with err.code 'INVALID_ATTRIBUTES'
 * @param {number} [opts.ttlSeconds=3600]
 */
function sign({ arn, role, userId, participantId, displayName, attributes, ttlSeconds = 3600 }) {
  if (!arn) throw new Error('arn required');
  if (!STAGE_ROLES.has(role)) throw new Error('invalid role');
  const attrs = validateAttributes(attributes);
  if (!attrs.ok) throw attributesError(attrs.error);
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

  const claims = { arn, role, aud: TOKEN_TYPE_STAGE, iss: TOKEN_ISSUER };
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
  if (attrs.attributes) claims.attributes = attrs.attributes;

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
  const userIdError = chatUserIdError(userId === undefined || userId === null ? userId : String(userId));
  if (userIdError) {
    const err = new Error(userIdError);
    err.code = 'INVALID_CHAT_USER_ID';
    throw err;
  }
  const caps = Array.from(new Set(['VIEW_MESSAGES', ...capabilities]))
    .filter((c) => CHAT_CAPABILITIES.has(c));
  const k = activeKey();
  const claims = { arn, sub: String(userId), capabilities: caps, aud: TOKEN_TYPE_CHAT, iss: TOKEN_ISSUER };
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

/**
 * Classify verified claims as a stage or chat token, or null if they are
 * neither.
 *
 * Typed tokens (`aud` present) must name a known type and be consistent with
 * it: 'stage' needs a media role and no capabilities; 'chat' needs a chat
 * capability and no role. With `checkIssuer` (set for RS256 tokens, which
 * only this service signs) a typed token must also carry our `iss`; the
 * HS256 fallback leaves it off because those tokens name external issuers.
 *
 * Tokens minted before `aud` existed are classified by the claims they
 * already carry. sign() always set a media role and never capabilities;
 * signChat() always set VIEW_MESSAGES and never a role — so the two shapes are
 * disjoint and the inference is exact. Anything else (both, neither, an
 * unknown role such as 'admin') is unclassifiable.
 *
 * @param {object} claims  verified JWT payload
 * @param {{checkIssuer?: boolean}} [opts]
 * @returns {'stage'|'chat'|null}
 */
function classifyTokenType(claims, { checkIssuer = false } = {}) {
  if (!claims || typeof claims !== 'object') return null;
  const hasMediaRole = STAGE_ROLES.has(claims.role);
  const hasRoleClaim = claims.role !== undefined;
  const hasCapsClaim = claims.capabilities !== undefined;
  const stageShaped = hasMediaRole && !hasCapsClaim;
  const chatShaped = hasChatCapability(claims) && !hasRoleClaim;

  if (claims.aud === undefined) {
    if (stageShaped) return TOKEN_TYPE_STAGE;
    if (chatShaped) return TOKEN_TYPE_CHAT;
    return null;
  }
  if (checkIssuer && claims.iss !== TOKEN_ISSUER) return null;
  if (claims.aud === TOKEN_TYPE_STAGE) return stageShaped ? TOKEN_TYPE_STAGE : null;
  if (claims.aud === TOKEN_TYPE_CHAT) return chatShaped ? TOKEN_TYPE_CHAT : null;
  return null;
}

function tokenTypeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Throw unless `claims` classify as `expected` (or as any known type when
 * `expected` is omitted). Returns the classified type.
 */
function assertTokenType(claims, expected, classifyOpts) {
  if (expected !== undefined && expected !== TOKEN_TYPE_STAGE && expected !== TOKEN_TYPE_CHAT) {
    throw new Error(`unknown tokenType expectation: ${expected}`);
  }
  const tokenType = classifyTokenType(claims, classifyOpts);
  if (!tokenType) throw tokenTypeError('TOKEN_TYPE_UNKNOWN', 'token is neither a stage nor a chat token');
  if (expected && tokenType !== expected) {
    throw tokenTypeError('TOKEN_TYPE_MISMATCH', `expected a ${expected} token, got a ${tokenType} token`);
  }
  return tokenType;
}

/**
 * Verify an RS256 stage or chat token.
 *
 * @param {string} token
 * @param {object} [opts]
 * @param {'stage'|'chat'} [opts.tokenType]  accept only this type. Omitted:
 *   accept either type. Unclassifiable tokens are always refused.
 *   (Other keys, e.g. the legacy `secret`, are ignored.)
 * @returns {object} whitelisted claims plus `tokenType`
 * @throws on a bad signature or expiry, or with err.code
 *   'TOKEN_TYPE_UNKNOWN' / 'TOKEN_TYPE_MISMATCH' on a type failure
 */
function verify(token, opts) {
  const expected = opts && opts.tokenType;
  if (expected !== undefined && expected !== TOKEN_TYPE_STAGE && expected !== TOKEN_TYPE_CHAT) {
    throw new Error(`unknown tokenType expectation: ${expected}`);
  }
  const header = decodeHeader(token) || {};
  // A token with a kid is checked against that key only; an unknown kid is
  // looked up in the shared key set in the background (rate-limited) and
  // this call fails with err.code KID_UNKNOWN. Tokens without a kid (none are
  // minted here) are tried against every key.
  const hasKid = typeof header.kid === 'string' && header.kid !== '';
  const keys = allPublicKeys(hasKid ? { kid: header.kid } : undefined);
  let ordered = keys;
  let lastErr;
  if (hasKid) {
    const match = keys.find((k) => k.kid === header.kid);
    ordered = match ? [match] : [];
    if (!match) {
      lastErr = new Error(`unknown signing key id ${String(header.kid).slice(0, 64)}`);
      lastErr.code = 'KID_UNKNOWN';
      lastErr.kid = header.kid;
    }
  }

  let decoded;
  let kid;
  for (const k of ordered) {
    try {
      decoded = jwt.verify(token, k.publicKey, { algorithms: ['RS256'] });
      kid = k.kid;
      break;
    } catch (e) { lastErr = e; }
  }

  let tokenType;
  if (decoded) {
    try { tokenType = assertTokenType(decoded, expected, { checkIssuer: true }); }
    catch (e) { lastErr = e; decoded = undefined; }
  }

  const m = metrics();
  if (!decoded) {
    if (m && typeof m.incJwtVerified === 'function') {
      try { m.incJwtVerified('RS256', 'fail'); } catch (_) {}
    }
    throw lastErr || new Error('no valid key');
  }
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
    kid,
    tokenType,
  };
}

module.exports = {
  sign,
  signChat,
  verify,
  classifyTokenType,
  assertTokenType,
  hasCapability,
  hasChatCapability,
  validateAttributes,
  ATTRIBUTES_MAX_TOTAL_BYTES,
  ATTRIBUTE_KEY_MAX_BYTES,
  ATTRIBUTES_MAX_ENTRIES,
  CHAT_CAPABILITIES,
  TOKEN_ISSUER,
  TOKEN_TYPES,
};
