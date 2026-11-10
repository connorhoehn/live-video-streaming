const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/chat-tokens
//
// Mirrors AWS IVS Chat `CreateChatTokenCommand`. Returns a short-lived
// RS256 JWT carrying the requested capabilities. The chat WebSocket
// (src/chat/chatWsServer.js) accepts the token and gates SEND_MESSAGE /
// DELETE_MESSAGE / DISCONNECT_USER per message.
//
// Body shape:
//   { userId: str (1..128 UTF-16 units, the UserId limit the chat socket's
//             DISCONNECT_USER action and IVS apply), capabilities?: ["SEND_MESSAGE","DELETE_MESSAGE",
//                                  "DISCONNECT_USER"],
//     attributes?: object, sessionDurationInMinutes?: int (default 60) }
//   sessionDurationInMinutes: positive integer, clamped to
//   LVS_CHAT_TOKEN_MAX_SESSION_MINUTES (default 180, the IVS limit);
//   a non-integer or non-positive value is a 400.
//
// Response shape (matches the IVS Chat shape closely enough that
// @amazon-ivs/chat-messaging's TokenProvider works without modification):
//   { token, sessionExpirationTime, tokenExpirationTime }
//
// Auth: ADMIN_TOKEN bearer. (Same posture as participantTokens — IVS
// itself requires AWS credentials to mint chat tokens; we put it behind
// the admin/service token.)

'use strict';

const { signChat, CHAT_CAPABILITIES } = require('../../auth/participantTokens');
const { isAuthorized } = require('../../auth/adminAuth');
const { parseCapEnv } = require('../../config/caps');
const { MAX_IDENTIFIER_LENGTH } = require('../../chat/chatLimits');

const DEFAULT_SESSION_MINUTES = 60;
// AWS IVS Chat caps sessionDurationInMinutes at 180.
const DEFAULT_MAX_SESSION_MINUTES = 180;

// Upper bound on sessionDurationInMinutes, LVS_CHAT_TOKEN_MAX_SESSION_MINUTES
// (default 180). "No cap" spellings (0, unlimited) are not honoured.
function maxSessionMinutes() {
  const v = parseCapEnv('LVS_CHAT_TOKEN_MAX_SESSION_MINUTES', DEFAULT_MAX_SESSION_MINUTES);
  return Number.isFinite(v) ? v : DEFAULT_MAX_SESSION_MINUTES;
}

// Absent (undefined/null) → default; otherwise a positive integer JSON
// number, clamped to the maximum; anything else is a 400 (IVS answers a
// ValidationException for the same inputs).
function resolveSessionMinutes(raw) {
  if (raw === undefined || raw === null) return { ok: true, minutes: DEFAULT_SESSION_MINUTES };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    return { ok: false, error: 'sessionDurationInMinutes must be a positive integer' };
  }
  return { ok: true, minutes: Math.min(raw, maxSessionMinutes()) };
}

const post = (deps) => async (req, res) => {
  // hub#1233 — module-log fallback for tests that bypass app middleware.
  if (!req.log) req.log = log;
  try {
    if (!process.env.ADMIN_TOKEN) {
      return res.status(500).json({ error: 'server misconfigured: ADMIN_TOKEN unset' });
    }
    if (!isAuthorized(req)) {
      return res.status(401).type('text/plain').send('unauthorized');
    }
    const arn = decodeURIComponent(req.params.arn);
    req.log = req.log.child({ arn });
    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const userId = body.userId;
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId required' });
    }
    // The same bound DISCONNECT_USER (src/chat/chatLimits.js) puts on the
    // UserId it targets: a longer id could chat but never be disconnected.
    if (userId.length > MAX_IDENTIFIER_LENGTH) {
      return res.status(400).json({ error: `userId exceeds ${MAX_IDENTIFIER_LENGTH} characters` });
    }

    const reqCaps = Array.isArray(body.capabilities) ? body.capabilities : [];
    for (const c of reqCaps) {
      if (!CHAT_CAPABILITIES.has(c)) {
        return res.status(400).json({ error: `unknown capability: ${c}` });
      }
    }

    const duration = resolveSessionMinutes(body.sessionDurationInMinutes);
    if (!duration.ok) return res.status(400).json({ error: duration.error });
    const ttlSeconds = duration.minutes * 60;

    const attributes = (body.attributes && typeof body.attributes === 'object')
      ? body.attributes
      : undefined;

    let token;
    try {
      token = signChat({ arn, userId, capabilities: reqCaps, attributes, ttlSeconds });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const now = Date.now();
    const exp = new Date(now + ttlSeconds * 1000).toISOString();
    res.status(200).json({
      token,
      sessionExpirationTime: exp,
      tokenExpirationTime: exp,
    });
  } catch (err) {
    req.log.error({ err: err.message }, 'chat-tokens post failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { post };
