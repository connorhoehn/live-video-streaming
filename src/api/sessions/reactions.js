'use strict';

// POST /api/sessions/:id/reactions { emojiType, userId }
// Rate limit: 5 reactions/sec per user (in-memory token bucket).
// Emits `reaction_sent` chat event and persists last 1000 to Redis.

const ALLOWED_EMOJI = new Set(['❤️', '👏', '😂', '🔥', '😮']);
const RATE_LIMIT = 5; // per window
const WINDOW_MS = 1000;

// In-memory token bucket: userId -> { tokens, windowStart }
const buckets = new Map();

function checkRateLimit(userId) {
  const now = Date.now();
  let b = buckets.get(userId);
  if (!b || now - b.windowStart >= WINDOW_MS) {
    b = { tokens: RATE_LIMIT, windowStart: now };
    buckets.set(userId, b);
  }
  if (b.tokens <= 0) return false;
  b.tokens--;
  return true;
}

function postReaction(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (!['LIVE', 'CREATING'].includes(session.status)) {
        return res.status(409).json({ error: `session is ${session.status}` });
      }

      const { emojiType, userId } = req.body || {};
      if (!userId) return res.status(400).json({ error: 'userId required' });
      if (!ALLOWED_EMOJI.has(emojiType)) {
        return res.status(400).json({ error: `emojiType must be one of: ${[...ALLOWED_EMOJI].join(', ')}` });
      }

      if (!checkRateLimit(userId)) {
        return res.status(429).json({ error: 'rate limit exceeded (5 reactions/sec per user)' });
      }

      const timestamp = new Date().toISOString();
      const reaction = { emojiType, userId, timestamp };

      // Emit chat event
      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'reaction_sent', ...reaction }).catch(() => {});
      }

      // Persist last 1000 reactions
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        const key = `reactions:${session.id}`;
        await redis.rPush(key, JSON.stringify(reaction));
        await redis.lTrim(key, -1000, -1);
      }

      res.status(201).json(reaction);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { postReaction, ALLOWED_EMOJI };
