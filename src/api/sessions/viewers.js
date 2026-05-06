'use strict';

// GET /api/sessions/:id/viewers — live viewer count, cached 15s in-memory. No auth required.

const CACHE_TTL_MS = 15_000;
const cache = new Map(); // sessionId -> { count, fetchedAt }

function getViewers(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, viewerTracker } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const cached = cache.get(session.id);
      if (cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS) {
        return res.json({ count: cached.count });
      }

      let count = 0;
      if (viewerTracker && session.claimedResources && session.claimedResources.channelArn) {
        count = await viewerTracker.getViewerCount(session.claimedResources.channelArn).catch(() => 0);
      }

      cache.set(session.id, { count, fetchedAt: Date.now() });
      res.set('Cache-Control', 'public, max-age=15');
      res.json({ count });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// Exported for testing cache invalidation
function _clearCache() { cache.clear(); }

module.exports = { getViewers, _clearCache };
