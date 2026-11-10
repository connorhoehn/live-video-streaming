'use strict';

/**
 * Chat moderation control plane (AWS IVS Chat DeleteMessage /
 * DisconnectUser / room messageReviewHandler, plus LVS's moderation log).
 *
 *   DELETE /api/channels/:arn/chat/messages/:messageId   body|query { reason? }   → 200 { arn, messageId }
 *   POST   /api/channels/:arn/chat/users/:userId/disconnect   body { reason? }    → 200 { arn, userId }
 *   PUT    /api/channels/:arn/chat/message-review-handler
 *            body { uri, fallbackResult?: 'ALLOW'|'DENY', timeoutMs? }            → 200 { arn, messageReviewHandler }
 *   DELETE /api/channels/:arn/chat/message-review-handler                        → 204
 *   GET    /api/channels/:arn/chat/message-review-handler                        → 200 { arn, messageReviewHandler|null }
 *   GET    /api/channels/:arn/chat/moderation-log?maxResults=&nextToken=        → 200 { arn, entries, nextToken? }
 *
 * DeleteMessage and DisconnectUser call the same ChatHub methods as the
 * WebSocket DELETE_MESSAGE / DISCONNECT_USER actions, so the effect is
 * identical: every pod's clients get MESSAGE_DELETED / USER_DISCONNECTED
 * over the chat bus, the message leaves the history, the user's sockets
 * close with 4001.
 *
 * Auth (requireChannelOwner): these are control-plane calls in IVS (AWS
 * credentials, never a chat token), so they take server credentials or the
 * channel owner's — the admin token, the service token, or this channel's
 * stream key — the same set as POST /chat/events (authorizeSendEvent in
 * ./chat-events.js). A participant or chat token gets 403, unlike
 * publisherAuth, which admits guest publisher JWTs. No credential → 401.
 * The channel must exist (404).
 *
 * requireChatModerator additionally admits a chat token minted for this
 * channel that carries a moderation capability (DELETE_MESSAGE or
 * DISCONNECT_USER); the pin routes use it (./chatPins.js).
 *
 * Both middlewares set `req.chatActor` ({ userId, credential }), which the
 * handlers pass to ChatHub for the moderation log.
 *
 * Mounted in ./index.js (rate limit and body parser there).
 */

const log = require('../../log').child({ subsystem: 'api-chat-moderation' });
const { isAuthorized } = require('../../auth/adminAuth');
const { verify } = require('../../auth/participantTokens');
const { isServiceToken } = require('../../middleware/cognito-auth');
const { validateDeleteInput, validateDisconnectInput } = require('../../chat/chatLimits');

const MODERATION_CAPABILITIES = ['DELETE_MESSAGE', 'DISCONNECT_USER'];

/**
 * Resolve the caller's credential for `arn`.
 *   { ok: true, actor: { userId, credential } }
 *   { ok: false, status: 401|403 }
 */
async function authorizeChatControl(req, arn, channelStore, { allowModeratorToken = false } = {}) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return { ok: false, status: 401 };
  const tok = m[1].trim();

  if (isAuthorized(req)) return { ok: true, actor: { userId: 'server', credential: 'admin' } };
  if (isServiceToken(tok)) return { ok: true, actor: { userId: 'server', credential: 'service' } };

  if (channelStore && typeof channelStore.resolveByKey === 'function') {
    const ch = await channelStore.resolveByKey(tok);
    if (ch && ch.arn === arn) return { ok: true, actor: { userId: 'server', credential: 'streamKey' } };
    if (ch) return { ok: false, status: 403 };
  }

  let claims = null;
  try { claims = verify(tok); } catch (_) { /* not an RS256 token LVS minted */ }
  if (!claims) return { ok: false, status: 401 };
  if (allowModeratorToken && claims.tokenType === 'chat' && claims.arn === arn
    && Array.isArray(claims.capabilities)
    && MODERATION_CAPABILITIES.some((c) => claims.capabilities.includes(c))) {
    return { ok: true, actor: { userId: String(claims.sub || 'unknown'), credential: 'chatToken' } };
  }
  // A known credential without the right to moderate this channel.
  return { ok: false, status: 403 };
}

function chatAuthMiddleware(deps, opts) {
  return async (req, res, next) => {
    const arn = decodeURIComponent(req.params.arn);
    let auth;
    try {
      auth = await authorizeChatControl(req, arn, deps.channelStore, opts);
    } catch (err) {
      log.error({ arn, err: err && err.message }, 'chat moderation auth check failed');
      return res.status(500).json({ error: 'auth check failed' });
    }
    if (!auth.ok) {
      const who = opts.allowModeratorToken
        ? 'the admin token, the service token, the channel stream key, or a moderator chat token for this channel'
        : 'the admin token, the service token, or the channel stream key';
      return res.status(auth.status).json({
        error: auth.status === 403 ? `this call requires ${who}` : `${who} required`,
      });
    }
    if (deps.channelStore && typeof deps.channelStore.get === 'function') {
      let channel;
      try {
        channel = await deps.channelStore.get(arn);
      } catch (err) {
        log.error({ arn, err: err && err.message }, 'channelStore.get failed');
        return res.status(500).json({ error: 'channel lookup failed' });
      }
      if (!channel) return res.status(404).json({ error: 'channel not found' });
    }
    req.chatActor = auth.actor;
    return next();
  };
}

/** Admin token, service token or this channel's stream key. */
function requireChannelOwner(deps) {
  return chatAuthMiddleware(deps, { allowModeratorToken: false });
}

/** As requireChannelOwner, or a chat token for this channel with a moderation capability. */
function requireChatModerator(deps) {
  return chatAuthMiddleware(deps, { allowModeratorToken: true });
}

function hubOr503(deps, res, method) {
  const hub = deps.chatHub;
  if (!hub || typeof hub[method] !== 'function') {
    res.status(503).json({ error: 'chat not available' });
    return null;
  }
  return hub;
}

/** ChatHub errors carry an errorCode (400 / 404 / 503) that becomes the status. */
function sendHubError(res, err, arn, what) {
  const code = err && Number(err.errorCode);
  if (code === 400 || code === 404 || code === 503) return res.status(code).json({ error: err.message });
  log.error({ arn, err: err && err.message }, `${what} failed`);
  return res.status(500).json({ error: `${what} failed` });
}

function reasonFrom(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.reason !== undefined) return body.reason;
  return req.query ? req.query.reason : undefined;
}

const deleteMessage = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'deleteMessage');
  if (!hub) return undefined;
  const { messageId } = req.params;
  const reason = reasonFrom(req);
  try {
    validateDeleteInput({ messageId, reason }, hub.limits);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    await hub.deleteMessage({ arn, messageId, reason, actor: req.chatActor });
    log.info({ arn, messageId, actor: req.chatActor }, 'chat message deleted');
    return res.status(200).json({ arn, messageId });
  } catch (err) {
    return sendHubError(res, err, arn, 'delete message');
  }
};

const disconnectUser = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'disconnectUser');
  if (!hub) return undefined;
  const { userId } = req.params;
  const reason = reasonFrom(req);
  try {
    validateDisconnectInput({ userId, reason }, hub.limits);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    await hub.disconnectUser({ arn, userId, reason, actor: req.chatActor });
    log.info({ arn, userId, actor: req.chatActor }, 'chat user disconnected');
    return res.status(200).json({ arn, userId });
  } catch (err) {
    return sendHubError(res, err, arn, 'disconnect user');
  }
};

const setReviewHandler = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'setReviewHandler');
  if (!hub) return undefined;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!body) return res.status(400).json({ error: 'request body must be a JSON object' });
  try {
    const config = await hub.setReviewHandler(arn, {
      uri: body.uri, fallbackResult: body.fallbackResult, timeoutMs: body.timeoutMs,
    }, { actor: req.chatActor });
    log.info({ arn, fallbackResult: config.fallbackResult, timeoutMs: config.timeoutMs }, 'chat review handler set');
    return res.status(200).json({ arn, messageReviewHandler: config });
  } catch (err) {
    return sendHubError(res, err, arn, 'set review handler');
  }
};

const clearReviewHandler = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'clearReviewHandler');
  if (!hub) return undefined;
  try {
    await hub.clearReviewHandler(arn, { actor: req.chatActor });
    log.info({ arn }, 'chat review handler cleared');
    return res.status(204).end();
  } catch (err) {
    return sendHubError(res, err, arn, 'clear review handler');
  }
};

const getReviewHandler = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'getReviewHandler');
  if (!hub) return undefined;
  try {
    const config = await hub.getReviewHandler(arn);
    return res.status(200).json({ arn, messageReviewHandler: config || null });
  } catch (err) {
    return sendHubError(res, err, arn, 'read review handler');
  }
};

const getModerationLog = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res, 'listModerationLog');
  if (!hub) return undefined;
  const q = req.query || {};
  try {
    const page = await hub.listModerationLog(arn, { maxResults: q.maxResults, nextToken: q.nextToken });
    const out = { arn, entries: page.entries };
    if (page.nextToken) out.nextToken = page.nextToken;
    return res.status(200).json(out);
  } catch (err) {
    return sendHubError(res, err, arn, 'read moderation log');
  }
};

module.exports = {
  requireChannelOwner,
  requireChatModerator,
  deleteMessage,
  disconnectUser,
  setReviewHandler,
  clearReviewHandler,
  getReviewHandler,
  getModerationLog,
  sendHubError,
  _internals: { authorizeChatControl },
};
