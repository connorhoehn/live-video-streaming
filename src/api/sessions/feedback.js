'use strict';

// POST /api/sessions/:id/feedback { rating, comment }
//   Stores 1-5 star rating + optional comment. Auth required.
//   Idempotent — subsequent POSTs overwrite.
//
// GET /api/sessions/:id/feedback
//   Admin-only. Returns stored feedback record.

const { resolveOwnerId } = require('../sessions/auth');

const FEEDBACK_KEY = (id) => `session:${id}:feedback`;

function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m && m[1].trim() === (process.env.ADMIN_TOKEN || 'admin');
}

function postFeedback(deps) {
  return async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { rating, comment = '' } = req.body || {};
      if (!rating || typeof rating !== 'number' || rating < 1 || rating > 5) {
        return res.status(400).json({ error: 'rating must be 1-5' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const record = {
        sessionId: req.params.id,
        userId,
        rating: String(Math.round(rating)),
        comment: String(comment).slice(0, 1000),
        submittedAt: new Date().toISOString(),
      };
      await redis.hSet(FEEDBACK_KEY(req.params.id), record);
      res.status(201).json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function getFeedback(deps) {
  return async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(403).json({ error: 'admin only' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const raw = await redis.hGetAll(FEEDBACK_KEY(req.params.id)).catch(() => null);
      if (!raw || !raw.sessionId) return res.status(404).json({ error: 'not found' });
      res.json({
        sessionId: raw.sessionId,
        userId: raw.userId,
        rating: parseInt(raw.rating, 10),
        comment: raw.comment || '',
        submittedAt: raw.submittedAt,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { postFeedback, getFeedback };
