'use strict';

// GET /api/sessions/:id/ics — RFC 5545 calendar file (hub#1199).
// Public if session visibility=public; otherwise owner/admin only.

const { resolveOwnerId, isAdminToken } = require('./auth');
const { buildIcs } = require('../../utils/icsBuilder');

function getIcs(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (session.visibility !== 'public') {
        if (!isAdminToken(req)) {
          const userId = await resolveOwnerId(req);
          if (userId !== session.ownerId) {
            return res.status(403).json({ error: 'forbidden' });
          }
        }
      }

      const base = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3001}`;
      const publicUrl = `${base}/api/sessions/${session.id}`;

      const ics = buildIcs({
        sessionId: session.id,
        title: session.title,
        description: session.description,
        ownerId: session.ownerId,
        startIso: session.scheduledFor || session.startedAt || session.createdAt,
        endIso: session.scheduledEndsAt || session.endedAt,
        publicUrl,
      });

      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="session-${session.id}.ics"`);
      res.send(ics);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getIcs };
