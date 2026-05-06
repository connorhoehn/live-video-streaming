'use strict';

// POST /api/sessions/:id/raid { targetSessionId, message? }
// Owner-only. Validates target is live+public, emits raid_announced chat event,
// persists raid analytics event, returns { ok, targetSessionId, viewerCount }.

const { isAdminToken } = require('./auth');

module.exports = function raidRoutes(deps) {
  const express = require('express');
  const r = express.Router({ mergeParams: true });
  r.use(express.json({ limit: '4kb' }));

  r.post('/', async (req, res) => {
    try {
      const { sessionStore, redisMesh, chatHub } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      // Only the session owner or admin may initiate a raid
      const { userId } = req.body || {};
      const isOwner = isAdminToken(req) || (userId && userId === session.ownerId);
      if (!isOwner) return res.status(403).json({ error: 'owner only' });

      if (!['LIVE'].includes(session.status)) {
        return res.status(409).json({ error: `session is ${session.status}` });
      }

      const { targetSessionId, message } = req.body || {};
      if (!targetSessionId || typeof targetSessionId !== 'string') {
        return res.status(400).json({ error: 'targetSessionId required' });
      }
      if (targetSessionId === req.params.id) {
        return res.status(400).json({ error: 'cannot raid yourself' });
      }

      const target = await sessionStore.get(targetSessionId);
      if (!target) return res.status(404).json({ error: 'target session not found' });
      if (target.status !== 'LIVE') return res.status(409).json({ error: 'target is not live' });
      if (target.visibility === 'private') return res.status(403).json({ error: 'target is private' });

      // Estimate viewer count from Redis if available
      let viewerCount = 0;
      const redis = redisMesh && redisMesh.client;
      if (redis) {
        const countRaw = await redis.get(`session:${req.params.id}:viewers:count`).catch(() => null);
        viewerCount = countRaw ? parseInt(countRaw, 10) || 0 : 0;

        // Persist raid analytics event
        const event = {
          type: 'raid',
          fromSessionId: req.params.id,
          targetSessionId,
          viewerCount,
          message: message || null,
          ts: Date.now(),
        };
        await redis.rPush(`analytics:${req.params.id}:events`, JSON.stringify(event)).catch(() => {});
      }

      // Emit raid_announced to source session chat so viewers get redirected
      if (chatHub) {
        chatHub.sendSystemMessage(req.params.id, {
          type: 'raid_announced',
          targetSessionId,
          targetTitle: target.title || targetSessionId,
          viewerCount,
          message: message || null,
        }).catch(() => {});
      }

      res.json({ ok: true, targetSessionId, viewerCount });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
