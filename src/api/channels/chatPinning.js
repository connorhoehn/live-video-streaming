'use strict';

// POST /api/channels/:arn/chat/pin   { messageId } — pin a message (channel owner / admin)
// DELETE /api/channels/:arn/chat/pin               — unpin (channel owner / admin)
// GET  /api/channels/:arn/chat/pin                 — get current pinned message

const log = require('../../log').child({ subsystem: 'api-chat-pinning' });

function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m && m[1].trim() === (process.env.ADMIN_TOKEN || 'admin');
}

async function resolveAuth(channelStore, arn, req) {
  if (isAdmin(req)) return true;
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  if (!m) return false;
  const ch = await channelStore.resolveByKey(m[1].trim());
  return ch && ch.arn === arn;
}

function pinMessage(deps) {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(await resolveAuth(deps.channelStore, arn, req))) {
        return res.status(403).json({ error: 'channel owner or admin token required' });
      }

      const { messageId } = req.body || {};
      if (!messageId || typeof messageId !== 'string') {
        return res.status(400).json({ error: 'messageId required' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const key = `channel:${arn}:pinned`;
      const pinnedAt = new Date().toISOString();
      await redis.hSet(key, { messageId, pinnedAt });

      // Broadcast chat_pinned event for real-time delivery
      await redis.publish(`chat-bus:${arn}`, JSON.stringify({
        type: 'chat_pinned',
        messageId,
        pinnedAt,
      }));

      log.info({ arn, messageId }, 'message pinned');
      res.json({ messageId, pinnedAt });
    } catch (err) {
      log.error({ err: err.message }, 'pin message failed');
      res.status(500).json({ error: err.message });
    }
  };
}

function unpinMessage(deps) {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(await resolveAuth(deps.channelStore, arn, req))) {
        return res.status(403).json({ error: 'channel owner or admin token required' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const key = `channel:${arn}:pinned`;
      const existing = await redis.hGetAll(key);
      if (!existing || !existing.messageId) {
        return res.status(404).json({ error: 'no pinned message' });
      }

      await redis.del(key);

      await redis.publish(`chat-bus:${arn}`, JSON.stringify({
        type: 'chat_pinned',
        messageId: null,
        pinnedAt: null,
      }));

      log.info({ arn }, 'message unpinned');
      res.status(204).end();
    } catch (err) {
      log.error({ err: err.message }, 'unpin message failed');
      res.status(500).json({ error: err.message });
    }
  };
}

function getPinnedMessage(deps) {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ pinned: null });

      const key = `channel:${arn}:pinned`;
      const data = await redis.hGetAll(key);
      if (!data || !data.messageId) return res.json({ pinned: null });

      res.json({ pinned: data });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { pinMessage, unpinMessage, getPinnedMessage };
