'use strict';

/**
 * Chat slow mode for a channel: the minimum interval between two messages
 * from the same non-moderator user (enforced by ChatHub / chatLimits.js).
 *
 *   PUT    /api/channels/:arn/chat/slow-mode   body { intervalSeconds }  → 200 { arn, intervalSeconds }
 *   DELETE /api/channels/:arn/chat/slow-mode                             → 204
 *   GET    /api/channels/:arn/chat/slow-mode                             → 200 { arn, intervalSeconds }
 *
 * `intervalSeconds` is an integer from 0 (off) to MAX_SLOW_MODE_SECONDS.
 * ChatHub errors carry an `errorCode` (400 bad value, 503 chat store
 * unavailable) that becomes the HTTP status.
 *
 * Auth is wired in index.js. Changing slow mode is room configuration, a
 * control-plane call (IVS UpdateRoom), so it takes the channel's stream key
 * or the admin token: `channelOwnerOnly` refuses the guest-publisher JWT
 * that publisherAuth also admits, as key rotation does.
 */

const log = require('../../log').child({ subsystem: 'api-chat-slow-mode' });
const { MAX_SLOW_MODE_SECONDS } = require('../../chat/chatLimits');
const { actorFromRequest } = require('../../chat/moderationLog');

/** After publisherAuth: only the stream key or the admin token. */
function channelOwnerOnly(req, res, next) {
  if (req.authMode !== 'streamKey' && req.authMode !== 'admin') {
    return res.status(403).json({ error: 'stream key or admin token required' });
  }
  return next();
}

function hubOr503(deps, res) {
  const hub = deps.chatHub;
  if (!hub || typeof hub.setSlowMode !== 'function') {
    res.status(503).json({ error: 'chat not available' });
    return null;
  }
  return hub;
}

function sendHubError(res, err, arn, what) {
  const code = err && Number(err.errorCode);
  if (code === 400 || code === 503) return res.status(code).json({ error: err.message });
  log.error({ arn, err: err && err.message }, `${what} failed`);
  return res.status(500).json({ error: 'slow mode update failed' });
}

const setSlowMode = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const { intervalSeconds } = req.body || {};
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > MAX_SLOW_MODE_SECONDS) {
    return res.status(400).json({
      error: `intervalSeconds must be an integer from 0 to ${MAX_SLOW_MODE_SECONDS}`,
    });
  }
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  try {
    const r = await hub.setSlowMode(arn, intervalSeconds, { actor: actorFromRequest(req) });
    log.info({ arn, intervalSeconds }, 'chat slow mode set');
    return res.status(200).json({ arn, intervalSeconds: r && Number.isInteger(r.intervalSeconds) ? r.intervalSeconds : intervalSeconds });
  } catch (err) {
    return sendHubError(res, err, arn, 'set slow mode');
  }
};

const clearSlowMode = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  try {
    await hub.clearSlowMode(arn, { actor: actorFromRequest(req) });
    log.info({ arn }, 'chat slow mode cleared');
    return res.status(204).end();
  } catch (err) {
    return sendHubError(res, err, arn, 'clear slow mode');
  }
};

const getSlowMode = (deps) => async (req, res) => {
  const arn = decodeURIComponent(req.params.arn);
  const hub = hubOr503(deps, res);
  if (!hub) return undefined;
  try {
    const intervalSeconds = await hub.getSlowMode(arn);
    return res.json({ arn, intervalSeconds: Number(intervalSeconds) || 0 });
  } catch (err) {
    return sendHubError(res, err, arn, 'read slow mode');
  }
};

module.exports = { channelOwnerOnly, setSlowMode, clearSlowMode, getSlowMode };
