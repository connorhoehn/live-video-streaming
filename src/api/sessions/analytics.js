'use strict';

// GET /api/sessions/:id/analytics  — owner-only, post-session engagement metrics

const { computeSummary } = require('../../services/analyticsCollector');
const { isAdminToken } = require('./auth');

module.exports = function analyticsHandler(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, redisMesh } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const { userId } = req.query;
      const isOwner = isAdminToken(req) || (userId && userId === session.ownerId);
      if (!isOwner) return res.status(403).json({ error: 'owner only' });

      const redis = redisMesh && redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'redis unavailable' });

      const summary = await computeSummary(redis, req.params.id);
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
};
