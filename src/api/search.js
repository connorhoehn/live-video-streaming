'use strict';

// GET /api/search?q=&type=creators|sessions|recordings|all&limit=
//
// Naive Redis SCAN-based substring search. Pluggable via SEARCH_BACKEND env:
//   naive (default) — Redis SCAN + in-memory filter
//   opensearch / meilisearch — reserved for future integration

const SEARCH_BACKEND = process.env.SEARCH_BACKEND || 'naive';

async function naiveSearch(redis, q, type, limit) {
  const lq = q.toLowerCase();
  const results = { creators: [], sessions: [], recordings: [] };
  if (!lq) return results;

  const want = (t) => type === 'all' || type === t;

  // Sessions: scan session:* keys
  if (want('sessions') || want('recordings')) {
    let cursor = 0;
    const found = [];
    do {
      const reply = await redis.scan(cursor, { MATCH: 'session:*', COUNT: 200 }).catch(() => ({ cursor: 0, keys: [] }));
      cursor = reply.cursor;
      found.push(...reply.keys.filter(k => !k.includes(':')));
    } while (cursor !== 0 && found.length < limit * 4);

    // Actually sessions are stored as JSON strings in a hash or just a key
    // The sessionStore uses `session:<id>` keys. Let's mGet them.
    const sessKeys = [...new Set(found)].slice(0, limit * 4);
    const vals = sessKeys.length ? await redis.mGet(sessKeys).catch(() => []) : [];
    for (const v of vals) {
      if (!v) continue;
      let s;
      try { s = JSON.parse(v); } catch { continue; }
      if (!s || typeof s !== 'object') continue;
      const searchable = `${s.title || ''} ${s.description || ''} ${s.ownerId || ''}`.toLowerCase();
      if (!searchable.includes(lq)) continue;
      if (want('sessions') && ['LIVE', 'SCHEDULED', 'ENDED'].includes(s.status)) {
        results.sessions.push({ id: s.id, title: s.title, status: s.status, ownerId: s.ownerId, startTime: s.startTime });
      }
      if (want('recordings') && s.recordingUrl) {
        results.recordings.push({ id: s.id, title: s.title, recordingUrl: s.recordingUrl, endTime: s.endTime });
      }
      if (results.sessions.length + results.recordings.length >= limit * 2) break;
    }
  }

  // Creators/users: scan user:* profile keys
  if (want('creators')) {
    let cursor = 0;
    const found = [];
    do {
      const reply = await redis.scan(cursor, { MATCH: 'user:*:profile', COUNT: 200 }).catch(() => ({ cursor: 0, keys: [] }));
      cursor = reply.cursor;
      found.push(...reply.keys);
    } while (cursor !== 0 && found.length < limit * 2);

    const profileKeys = [...new Set(found)].slice(0, limit * 2);
    const vals = profileKeys.length ? await redis.mGet(profileKeys).catch(() => []) : [];
    for (const v of vals) {
      if (!v) continue;
      let p;
      try { p = JSON.parse(v); } catch { continue; }
      if (!p) continue;
      const searchable = `${p.handle || ''} ${p.displayName || ''} ${p.userId || ''}`.toLowerCase();
      if (!searchable.includes(lq)) continue;
      results.creators.push({ userId: p.userId, handle: p.handle, displayName: p.displayName, avatarUrl: p.avatarUrl });
      if (results.creators.length >= limit) break;
    }
  }

  return results;
}

module.exports = (deps) => async (req, res) => {
  try {
    const redis = deps.redisMesh && deps.redisMesh.client;
    if (!redis) return res.status(503).json({ error: 'unavailable' });
    const q = String(req.query.q || '').trim();
    const type = ['creators', 'sessions', 'recordings', 'all'].includes(req.query.type) ? req.query.type : 'all';
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    if (!q) return res.json({ creators: [], sessions: [], recordings: [], query: q });

    if (SEARCH_BACKEND !== 'naive') {
      return res.status(501).json({ error: `search backend '${SEARCH_BACKEND}' not yet integrated` });
    }

    const results = await naiveSearch(redis, q, type, limit);
    res.json({ ...results, query: q, backend: 'naive' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
