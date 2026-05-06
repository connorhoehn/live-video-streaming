'use strict';

// POST /api/sessions/:id/report { msgId, reportedUserId } — viewer-reported chat (hub#1215).
// Auth required. Stores to Redis; admin queue endpoint in src/api/admin/reports.js.

const { resolveOwnerId } = require('./auth');

const REPORT_TTL_SEC = 30 * 24 * 3600; // 30 days

function submitReport(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, redisMesh } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const reporterId = await resolveOwnerId(req);
      if (!reporterId) return res.status(401).json({ error: 'auth required' });

      const { msgId, reportedUserId, reason } = req.body || {};
      if (!msgId) return res.status(400).json({ error: 'msgId required' });

      const redis = redisMesh && redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'storage unavailable' });

      const reportId = `rpt_${require('crypto').randomBytes(8).toString('base64url')}`;
      const report = {
        id: reportId,
        sessionId: session.id,
        msgId,
        reportedUserId: reportedUserId || null,
        reporterId,
        reason: reason || null,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };

      const key = `report:${session.id}:${reportId}`;
      await redis.hSet(key, Object.fromEntries(Object.entries(report).map(([k, v]) => [k, v ?? ''])));
      await redis.expire(key, REPORT_TTL_SEC);
      await redis.lPush('admin:reports', JSON.stringify({ key, reportId, sessionId: session.id, createdAt: report.createdAt }));
      await redis.lTrim('admin:reports', 0, 4999);

      res.status(201).json({ reportId, status: 'pending' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { submitReport };
