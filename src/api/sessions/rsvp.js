'use strict';

// RSVP endpoints:
//   POST   /api/sessions/:id/rsvp { status: going|interested }  — auth, idempotent
//   DELETE /api/sessions/:id/rsvp                               — auth
//   GET    /api/sessions/:id/rsvps?limit=50                     — list attendees

const { resolveOwnerId } = require('./auth');

function upsertRsvp(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, rsvpService } = deps;
      if (!sessionStore || !rsvpService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { status } = req.body || {};
      if (!status) return res.status(400).json({ error: 'status required' });

      const record = await rsvpService.upsert({ sessionId: session.id, userId, status });
      res.status(200).json(record);
    } catch (err) {
      const code = err.message.includes('invalid status') ? 400 : 500;
      res.status(code).json({ error: err.message });
    }
  };
}

function deleteRsvp(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, rsvpService } = deps;
      if (!sessionStore || !rsvpService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      await rsvpService.remove(session.id, userId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function listRsvps(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, rsvpService } = deps;
      if (!sessionStore || !rsvpService) return res.status(503).json({ error: 'service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
      const rsvps = await rsvpService.list(session.id, limit);
      res.json({ rsvps, count: rsvps.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { upsertRsvp, deleteRsvp, listRsvps };
