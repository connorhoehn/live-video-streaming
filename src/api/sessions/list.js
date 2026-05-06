'use strict';

// GET /api/sessions?status=LIVE&visibility=public&category=Music&tag=jazz&cursor=<id>&limit=20
// Discovery feed — cursor-paginated, sorted by viewerCount desc (hub#1204).
// Category enum from CATEGORIES_JSON env var. Tags are string[] on session metadata.
// Cache 10s in-process to reduce Redis scan pressure.

const CACHE_TTL_MS = 10_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

let _cache = null;
let _cacheKey = '';
let _cacheExpiry = 0;

function listSessions(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, redisMesh } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const status = (req.query.status || 'LIVE').toUpperCase();
      const visibility = req.query.visibility || null;
      const category = req.query.category || null;
      const tag = req.query.tag || null;
      const cursor = req.query.cursor || null;
      const limit = Math.min(parseInt(req.query.limit, 10) || DEFAULT_LIMIT, MAX_LIMIT);

      const cacheKey = `${status}:${visibility || '*'}:${category || '*'}:${tag || '*'}`;
      const now = Date.now();

      let sessions;
      if (_cache && _cacheKey === cacheKey && now < _cacheExpiry) {
        sessions = _cache;
      } else {
        const raw = await sessionStore.listByStatus(status);
        sessions = raw
          .filter(s => !visibility || s.visibility === visibility)
          .filter(s => !category || s.category === category)
          .filter(s => !tag || (Array.isArray(s.tags) && s.tags.includes(tag)))
          .map(s => {
            const { streamKey, ...pub } = s;
            return pub;
          });

        // Sort by viewerCount desc, then startedAt desc
        sessions.sort((a, b) => {
          const vc = (parseInt(b.viewerCount, 10) || 0) - (parseInt(a.viewerCount, 10) || 0);
          if (vc !== 0) return vc;
          return (b.startedAt || b.createdAt || '') > (a.startedAt || a.createdAt || '') ? 1 : -1;
        });

        _cache = sessions;
        _cacheKey = cacheKey;
        _cacheExpiry = now + CACHE_TTL_MS;
      }

      // Cursor pagination: find cursor position in sorted list
      let startIdx = 0;
      if (cursor) {
        const idx = sessions.findIndex(s => s.id === cursor);
        if (idx !== -1) startIdx = idx + 1;
      }

      const page = sessions.slice(startIdx, startIdx + limit);
      const nextCursor = page.length === limit ? page[page.length - 1].id : null;

      res.json({ sessions: page, nextCursor, total: sessions.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function _clearCache() { _cache = null; _cacheKey = ''; _cacheExpiry = 0; }

module.exports = { listSessions, _clearCache };
