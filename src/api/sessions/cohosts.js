'use strict';

// Co-host management endpoints (hub#1241):
//   POST   /api/sessions/:id/cohosts { userId }     — owner-only, promote to co-host
//   DELETE /api/sessions/:id/cohosts/:userId        — owner-only, remove co-host
//   GET    /api/sessions/:id/cohosts                — owner-only, list co-hosts
// Co-hosts stored in cohosts:<sessionId> SET.
// Emits cohost_promoted / cohost_removed chat events.

const { requireOwner } = require('./auth');

function addCohost(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { userId } = req.body || {};
      if (!userId) return res.status(400).json({ error: 'userId required' });
      if (String(userId) === String(session.ownerId)) {
        return res.status(400).json({ error: 'owner is already the host' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.sAdd(`cohosts:${session.id}`, String(userId));
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'cohost_promoted',
          userId: String(userId),
        }).catch(() => {});
      }

      res.status(201).json({ ok: true, userId: String(userId), role: 'cohost' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function removeCohost(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { userId } = req.params;
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.sRem(`cohosts:${session.id}`, String(userId));
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'cohost_removed',
          userId: String(userId),
        }).catch(() => {});
      }

      res.json({ ok: true, userId: String(userId) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function listCohosts(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      const userIds = redis ? await redis.sMembers(`cohosts:${session.id}`) : [];
      res.json({ cohosts: userIds.map(id => ({ userId: id, role: 'cohost' })) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// Check if userId is co-host for a session (for use in auth middleware)
async function isCohost(sessionId, userId, redisMesh) {
  if (!redisMesh || !redisMesh.connected || !userId) return false;
  const members = await redisMesh.client.sMembers(`cohosts:${sessionId}`);
  return members.includes(String(userId));
}

module.exports = { addCohost, removeCohost, listCohosts, isCohost };
