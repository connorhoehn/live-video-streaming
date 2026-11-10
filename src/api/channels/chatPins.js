'use strict';

/**
 * Pinned chat message: one per channel, the way TikTok / Instagram Live pin
 * a single comment above the chat (IVS Chat has no pin concept).
 *
 *   PUT    /api/channels/:arn/chat/pin   body { messageId }   → 200 { arn, pinned }
 *   DELETE /api/channels/:arn/chat/pin                        → 204
 *   GET    /api/channels/:arn/chat/pin                        → 200 { arn, pinned|null }
 *
 * `pinned` is { messageId, message, pinnedBy, pinTime } where `message` is
 * the pinned MESSAGE frame as it was in history (IVS casing). The message
 * must be in the channel's recent history (404 otherwise); its copy is kept
 * with the pin, so the pin survives the message rolling out of history.
 * Pinning replaces any current pin. Deleting the pinned message unpins it.
 *
 * Connected clients are told with an EVENT frame (EventName `chat:pinned` /
 * `chat:unpinned`); a client that connects later gets the current pin's
 * `chat:pinned` frame right after the history replay.
 *
 * Writes take requireChatModerator (./chatModeration.js): the admin token,
 * the service token, the channel's stream key, or a chat token for this
 * channel with DELETE_MESSAGE or DISCONNECT_USER. Pin changes go to the
 * moderation log. Reading is mounted with the channel's read auth.
 */

const log = require('../../log').child({ subsystem: 'api-chat-pins' });
const { sendHubError } = require('./chatModeration');

function hubOr503(deps, res) {
  const hub = deps.chatHub;
  if (!hub || typeof hub.pinMessage !== 'function') {
    res.status(503).json({ error: 'chat not available' });
    return null;
  }
  return hub;
}

function view(pin) {
  if (!pin) return null;
  return {
    messageId: pin.Message && pin.Message.Id,
    message: pin.Message,
    pinnedBy: pin.PinnedBy,
    pinTime: pin.PinTime,
  };
}

const pinMessage = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (typeof body.messageId !== 'string' || body.messageId.length === 0) {
    return res.status(400).json({ error: 'messageId is required' });
  }
  try {
    const pin = await hub.pinMessage(arn, body.messageId, { actor: req.chatActor });
    log.info({ arn, messageId: body.messageId, actor: req.chatActor }, 'chat message pinned');
    return res.status(200).json({ arn, pinned: view(pin) });
  } catch (err) {
    return sendHubError(res, err, arn, 'pin message');
  }
};

const unpinMessage = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  try {
    const removed = await hub.unpinMessage(arn, { actor: req.chatActor });
    if (removed) log.info({ arn, actor: req.chatActor }, 'chat message unpinned');
    return res.status(204).end();
  } catch (err) {
    return sendHubError(res, err, arn, 'unpin message');
  }
};

const getPinnedMessage = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  try {
    return res.status(200).json({ arn, pinned: view(await hub.getPinnedMessage(arn)) });
  } catch (err) {
    return sendHubError(res, err, arn, 'read pin');
  }
};

module.exports = { pinMessage, unpinMessage, getPinnedMessage };
