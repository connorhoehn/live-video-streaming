'use strict';

// POST /api/sessions/:id/ads { creativeId, payload, when?, durationMs? }
// BROADCAST → timed-metadata HLS path
// HANGOUT   → chat event ad_overlay
// Returns 202 + adId

const crypto = require('crypto');
const { isAdminToken } = require('./auth');

module.exports = function adsHandler(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, redisMesh, chatHub } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const { userId } = req.body || {};
      const isOwner = isAdminToken(req) || (userId && userId === session.ownerId);
      if (!isOwner) return res.status(403).json({ error: 'owner only' });

      const { creativeId, payload, when, durationMs } = req.body || {};
      if (!creativeId) return res.status(400).json({ error: 'creativeId required' });

      const adId = crypto.randomBytes(8).toString('hex');
      const deliverAt = when ? new Date(when).getTime() : Date.now();
      const delay = Math.max(0, deliverAt - Date.now());

      async function deliver() {
        const adEvent = {
          type: 'ad_overlay',
          adId,
          creativeId,
          payload: payload || {},
          durationMs: durationMs || 15000,
          deliveredAt: new Date().toISOString(),
        };

        if (session.sessionType === 'BROADCAST') {
          // Route to HLS timed-metadata (best-effort)
          const arn = session.claimedResources && session.claimedResources.channelArn;
          if (arn && redisMesh && redisMesh.client) {
            const mdKey = `timedmeta:${arn}:queue`;
            await redisMesh.client.rPush(mdKey, JSON.stringify(adEvent)).catch(() => {});
          }
        } else if (chatHub) {
          // HANGOUT: emit as chat system event
          chatHub.sendSystemMessage(session.id, adEvent).catch(() => {});
        }
      }

      if (delay <= 0) {
        deliver().catch(() => {});
      } else {
        setTimeout(() => deliver().catch(() => {}), delay);
      }

      res.status(202).json({ adId, scheduledFor: new Date(deliverAt).toISOString() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
};
