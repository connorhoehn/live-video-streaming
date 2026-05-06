'use strict';

// Session lock endpoint (hub#1243):
//   POST /api/sessions/:id/lock { locked: bool } — owner-only
// Stores locked state in session HASH; emits session_locked/session_unlocked chat event.
// WHIP/WHEP/join handlers can check Redis key session:<id>:locked for fast gate.

const { requireOwner } = require('./auth');

function setLock(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { locked } = req.body || {};
      if (typeof locked !== 'boolean') return res.status(400).json({ error: 'locked (boolean) required' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        // Store in session HASH so it survives restarts
        await redis.hSet(`session:${session.id}`, { locked: String(locked) });
        // Fast gate key: present = locked, absent = open
        if (locked) {
          await redis.set(`session:${session.id}:locked`, '1');
        } else {
          await redis.del(`session:${session.id}:locked`);
        }
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: locked ? 'session_locked' : 'session_unlocked',
          locked,
        }).catch(() => {});
      }

      res.json({ ok: true, locked });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// Utility for other handlers to check if a session is locked
async function isSessionLocked(sessionId, redisMesh) {
  if (!redisMesh || !redisMesh.connected) return false;
  const val = await redisMesh.client.get(`session:${sessionId}:locked`);
  return !!val;
}

module.exports = { setLock, isSessionLocked };
