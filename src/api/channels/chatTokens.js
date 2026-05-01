const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/chat-tokens
//
// Mirrors AWS IVS Chat `CreateChatTokenCommand`. Returns a short-lived
// RS256 JWT carrying the requested capabilities. The chat WebSocket
// (src/chat/chatWsServer.js) accepts the token and gates SEND_MESSAGE /
// DELETE_MESSAGE / DISCONNECT_USER per message.
//
// Body shape:
//   { userId: str, capabilities?: ["SEND_MESSAGE","DELETE_MESSAGE",
//                                  "DISCONNECT_USER"],
//     attributes?: object, sessionDurationInMinutes?: int (default 60) }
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

function isAuthorized(req) {
  const expected = process.env.ADMIN_TOKEN || 'admin';
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return Boolean(m && m[1] === expected);
}

const post = (deps) => async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).type('text/plain').send('unauthorized');
    }
    const arn = decodeURIComponent(req.params.arn);
    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const userId = body.userId;
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId required' });
    }

    const reqCaps = Array.isArray(body.capabilities) ? body.capabilities : [];
    for (const c of reqCaps) {
      if (!CHAT_CAPABILITIES.has(c)) {
        return res.status(400).json({ error: `unknown capability: ${c}` });
      }
    }

    const minutes = Number.isFinite(body.sessionDurationInMinutes)
      ? Math.max(1, Math.min(180, body.sessionDurationInMinutes))
      : 60;
    const ttlSeconds = minutes * 60;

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
    log.error({ err: err.message }, 'chat-tokens post failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { post };
