'use strict';

// GET /api/admin/audit-log
//   Query params: cursor, actorId, sessionId, actionType, since, until, limit
//   Returns { entries: [...], nextCursor }

const { query } = require('../../services/auditLog');

function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m && m[1].trim() === (process.env.ADMIN_TOKEN || 'admin');
}

module.exports = (deps) => async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'admin token required' });
  try {
    const redis = deps.redisMesh && deps.redisMesh.client;
    if (!redis) return res.status(503).json({ error: 'unavailable' });
    const { cursor, actorId, sessionId, actionType, since, until, limit } = req.query;
    const result = await query(redis, { cursor, actorId, sessionId, actionType, since, until, limit });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
