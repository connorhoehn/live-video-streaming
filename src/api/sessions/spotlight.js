'use strict';

// Spotlight endpoints:
//   PUT    /api/sessions/:id/spotlight { featuredCreatorId, featuredCreatorName }  — owner-only
//   DELETE /api/sessions/:id/spotlight                                              — owner-only

const { requireOwner } = require('./auth');

function setSpotlight(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { featuredCreatorId, featuredCreatorName } = req.body || {};
      if (!featuredCreatorId) return res.status(400).json({ error: 'featuredCreatorId required' });

      // Validate target is live + public (if sessionStore can be queried)
      const target = await sessionStore.get(featuredCreatorId).catch(() => null);
      if (target && target.status !== 'LIVE') {
        return res.status(409).json({ error: 'featured session is not LIVE' });
      }
      if (target && target.visibility !== 'public') {
        return res.status(409).json({ error: 'featured session is not public' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.hSet(`session:${session.id}`, {
          spotlight: JSON.stringify({ featuredCreatorId, featuredCreatorName: featuredCreatorName || featuredCreatorId, setAt: new Date().toISOString() }),
        });
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'spotlight_changed',
          featuredCreatorId,
          featuredCreatorName: featuredCreatorName || featuredCreatorId,
        }).catch(() => {});
      }

      res.json({ ok: true, featuredCreatorId, featuredCreatorName: featuredCreatorName || featuredCreatorId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function clearSpotlight(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.hSet(`session:${session.id}`, { spotlight: '' });
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'spotlight_changed', featuredCreatorId: null }).catch(() => {});
      }

      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { setSpotlight, clearSpotlight };
