'use strict';

// POST /api/sessions/:id/invite-group { groupId } — bulk invite (hub#1203).
// Owner-only. Skips users already holding an active invite nonce.
// Emits session_invite notification to each member's notification queue.

const crypto = require('crypto');
const { requireOwner, resolveOwnerId, isAdminToken } = require('./auth');

const INVITE_TTL_SEC = 24 * 3600;

function inviteGroup(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, groupService, redisMesh } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });
      if (!groupService) return res.status(503).json({ error: 'group service unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const authorized = await requireOwner(req, session);
      if (!authorized) return res.status(403).json({ error: 'forbidden' });

      const { groupId } = req.body || {};
      if (!groupId) return res.status(400).json({ error: 'groupId required' });

      const group = await groupService.get(groupId);
      if (!group) return res.status(404).json({ error: 'group not found' });

      // Resolve the actual ownerId string for group ownership check
      const owner = isAdminToken(req) ? session.ownerId : await resolveOwnerId(req);
      if (group.ownerId !== owner) return res.status(403).json({ error: 'not your group' });

      const members = await groupService.getMembers(groupId);
      if (!members.length) return res.json({ invitedCount: 0, skippedCount: 0 });

      const redis = redisMesh && redisMesh.client;
      let invitedCount = 0;
      let skippedCount = 0;

      for (const userId of members) {
        // Check if already has a pending invite for this session
        if (redis) {
          const existKey = `session_invite:${session.id}:${userId}`;
          const already = await redis.get(existKey);
          if (already) { skippedCount++; continue; }
          await redis.set(existKey, '1', { EX: INVITE_TTL_SEC });
        }

        // Emit notification
        if (redis) {
          const nonce = crypto.randomBytes(6).toString('base64url');
          const notif = JSON.stringify({
            type: 'session_invite',
            sessionId: session.id,
            inviterId: owner,
            nonce,
            occurredAt: new Date().toISOString(),
          });
          await redis.lPush(`notifications:${userId}`, notif).catch(() => {});
          await redis.lTrim(`notifications:${userId}`, 0, 199).catch(() => {});
        }

        invitedCount++;
      }

      res.json({ invitedCount, skippedCount });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { inviteGroup };
