'use strict';

// GET /api/me/qoe-history?days=30
// Returns per-session QoE aggregates for the calling user's broadcast sessions.
// Data sourced from `qoe:session:<sessionId>` Redis hashes (written by
// the QoE collector when a BROADCAST session ends).
//
// Key: `qoe:session:<sessionId>` HASH fields:
//   ownerId, sessionId, avgBitrateBps, droppedFrames, rttMs, peakViewers,
//   startedAt, endedAt

const { resolveOwnerId } = require('../sessions/auth');

module.exports = (deps) => async (req, res) => {
  try {
    const redis = deps.redisMesh && deps.redisMesh.client;
    if (!redis) return res.status(503).json({ error: 'unavailable' });

    const userId = await resolveOwnerId(req);
    if (!userId) return res.status(401).json({ error: 'auth required' });

    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
    const since = Date.now() - days * 86400_000;

    // Get sessions owned by this user in the time window
    const sessionStore = deps.sessionStore;
    if (!sessionStore) return res.json([]);

    const owned = await sessionStore.listByOwner(userId).catch(() => []);
    const recent = owned.filter(s => {
      const t = s.startedAt ? new Date(s.startedAt).getTime() : 0;
      return t >= since && s.sessionType === 'BROADCAST';
    });

    // Fetch QoE data for each session
    const results = await Promise.all(recent.map(async (s) => {
      const qoe = await redis.hGetAll(`qoe:session:${s.id}`).catch(() => ({}));
      return {
        sessionId: s.id,
        title: s.title || '',
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        avgBitrateBps: qoe.avgBitrateBps ? parseInt(qoe.avgBitrateBps, 10) : null,
        droppedFrames: qoe.droppedFrames ? parseInt(qoe.droppedFrames, 10) : null,
        rttMs: qoe.rttMs ? parseFloat(qoe.rttMs) : null,
        peakViewers: qoe.peakViewers ? parseInt(qoe.peakViewers, 10) : null,
      };
    }));

    // Sort by startedAt desc
    results.sort((a, b) => (b.startedAt || '') > (a.startedAt || '') ? 1 : -1);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
