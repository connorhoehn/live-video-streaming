'use strict';

// GET  /api/admin/reports?status=pending&limit=50 — list reported messages (hub#1215).
// POST /api/admin/reports/:reportId/resolve { action: 'dismiss'|'delete-message'|'ban-user' }

const log = require('../../log').child({ subsystem: 'admin-reports' });

function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m && m[1].trim() === (process.env.ADMIN_TOKEN || 'admin');
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  // GET /api/admin/reports
  r.get('/', async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(401).json({ error: 'admin token required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const statusFilter = req.query.status || null;
      const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);

      // Read from admin:reports list (most recent first via lRange then reverse)
      const raw = await redis.lRange('admin:reports', 0, limit * 2 - 1);
      const pointers = raw.map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);

      const reports = [];
      for (const ptr of pointers) {
        if (reports.length >= limit) break;
        const fields = await redis.hGetAll(ptr.key);
        if (!fields || !fields.id) continue;
        if (statusFilter && fields.status !== statusFilter) continue;
        reports.push(fields);
      }

      res.json({ reports });
    } catch (err) {
      log.error({ err: err.message }, 'list reports failed');
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/admin/reports/:reportId/resolve
  r.post('/:reportId/resolve', async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(401).json({ error: 'admin token required' });
      const { action, sessionId } = req.body || {};
      if (!['dismiss', 'delete-message', 'ban-user'].includes(action)) {
        return res.status(400).json({ error: 'action must be dismiss|delete-message|ban-user' });
      }
      if (!sessionId) return res.status(400).json({ error: 'sessionId required' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const key = `report:${sessionId}:${req.params.reportId}`;
      const exists = await redis.hGet(key, 'id');
      if (!exists) return res.status(404).json({ error: 'report not found' });

      await redis.hSet(key, { status: action === 'dismiss' ? 'dismissed' : 'resolved', resolvedAction: action, resolvedAt: new Date().toISOString() });

      res.json({ ok: true, action });
    } catch (err) {
      log.error({ err: err.message }, 'resolve report failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
