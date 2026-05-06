'use strict';

// POST /api/sessions/:id/promo/click { creativeId, userId, ctaUrl }
// Idempotent within 30s window per (user, creative). Returns { ctaUrl }.

const crypto = require('crypto');

module.exports = function promoClickHandler(deps) {
  return async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const { creativeId, userId, ctaUrl } = req.body || {};
      if (!creativeId || typeof creativeId !== 'string') {
        return res.status(400).json({ error: 'creativeId required' });
      }

      const sessionId = req.params.id;

      // Idempotency: 30s window per (userId, creativeId)
      const dedupKey = `promo:click:${sessionId}:${creativeId}:${userId || 'anon'}`;
      const already = await redis.get(dedupKey).catch(() => null);
      if (already) return res.json({ ctaUrl: ctaUrl || '', duplicate: true });

      // Persist click event
      const event = {
        id: crypto.randomBytes(8).toString('hex'),
        sessionId,
        creativeId,
        userId: userId || null,
        ctaUrl: ctaUrl || null,
        ts: Date.now(),
      };
      await redis.rPush(`promo:${sessionId}:clicks`, JSON.stringify(event)).catch(() => {});
      await redis.set(dedupKey, '1', { EX: 30 }).catch(() => {});

      res.json({ ctaUrl: ctaUrl || '' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
};
