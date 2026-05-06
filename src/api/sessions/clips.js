'use strict';

// Live clip endpoint (hub#1187):
//   POST /api/sessions/:id/clips/live              — 202 {clipId, status:'pending'}, 1 clip/30s/user
//   GET  /api/sessions/:id/clips                   — list session clips
// Async extraction handled by clip-extractor worker via Redis queue clip:extract:queue.

const crypto = require('crypto');
const { resolveOwnerId } = require('./auth');

// In-memory rate limit: `${sessionId}:${userId}` -> lastClipAt
const clipRateLimit = new Map();
const RATE_WINDOW_MS = 30 * 1000;

function postLiveClip(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (session.status !== 'LIVE') {
        return res.status(409).json({ error: `session is ${session.status}, not LIVE` });
      }

      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const rlKey = `${session.id}:${userId}`;
      const lastClip = clipRateLimit.get(rlKey) || 0;
      if (Date.now() - lastClip < RATE_WINDOW_MS) {
        return res.status(429).json({ error: 'rate limit: 1 clip per 30s per user' });
      }
      clipRateLimit.set(rlKey, Date.now());

      const clipId = `clip_${crypto.randomBytes(12).toString('base64url')}`;
      const createdAt = new Date().toISOString();

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        // Store pending clip
        const meta = {
          clipId, sessionId: session.id, userId,
          status: 'pending', createdAt,
          channelArn: (session.claimedResources && session.claimedResources.channelArn) || '',
          durationSec: '10',
        };
        await redis.hSet(`liveclip:${clipId}`, meta);
        await redis.zAdd(`clips:user:${userId}`, { score: Date.now(), value: clipId });
        // Enqueue for extraction worker
        await redis.lPush('clip:extract:queue', JSON.stringify(meta));
      }

      res.status(202).json({ clipId, status: 'pending', createdAt });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function listSessionClips(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ clips: [] });

      // List clips by sessionId index
      const ids = await redis.sMembers(`clips:session:${session.id}`).catch(() => []);
      const clips = await Promise.all(ids.map(id => redis.hGetAll(`liveclip:${id}`)));
      res.json({ clips: clips.filter(c => c && c.clipId) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { postLiveClip, listSessionClips };
