'use strict';

// POST /api/sessions/:id/bounce { userId, reason? } (owner-only)
// Session-scoped kick: removes user from chat for this session.

const log = require('../../log').child({ subsystem: 'api-sessions-bounce' });
const { requireOwner } = require('./auth');

function bounceUser(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { userId, reason } = req.body || {};
      if (!userId) return res.status(400).json({ error: 'userId required' });

      // Session-scope ban: use session id as scope so it doesn't bleed to other sessions
      const scopeArn = session.id;
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.sAdd(`chatbans:${scopeArn}`, userId);
        await redis.hSet(`chatban:${scopeArn}:${userId}`, {
          userId,
          reason: reason || '',
          bannedAt: new Date().toISOString(),
          expiresAt: '',
          scope: 'session',
          sessionId: session.id,
        });
      }

      // Emit user_kicked chat event
      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'user_kicked',
          scope: 'session',
          userId,
          reason: reason || '',
        }).catch(() => {});
      }

      log.info({ sessionId: session.id, userId, reason }, 'user bounced from session');
      res.json({ ok: true, userId, scope: 'session' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { bounceUser };
