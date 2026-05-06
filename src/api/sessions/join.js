'use strict';

// POST /api/sessions/:id/join
// Returns { status: 'joined' | 'pending', token, participantId, expirationTime }
//
// - Host or requireApproval=false  → status 'joined', PUBLISH+SUBSCRIBE token, 12h TTL
// - Others with requireApproval=true → status 'pending', SUBSCRIBE-only token, 15min TTL

const crypto = require('crypto');
const { sign: signParticipant } = require('../../auth/participantTokens');
const { isAdminToken } = require('./auth');

function joinSession(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, lobbyStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (!['LIVE', 'CREATING'].includes(session.status)) {
        return res.status(409).json({ error: `session is ${session.status}` });
      }

      const { userId, displayName } = req.body || {};
      if (!userId) return res.status(400).json({ error: 'userId required' });

      // Block list: session owner can prevent specific users from joining
      if (session.ownerId && !isAdminToken(req) && userId !== session.ownerId) {
        const redis = deps.redisMesh && deps.redisMesh.client;
        if (redis) {
          const { isBlocked } = require('../../services/blockListService');
          if (await isBlocked(redis, session.ownerId, userId)) {
            return res.status(403).json({ error: 'not permitted to join this session' });
          }
        }
      }

      const participantId = `part_${crypto.randomBytes(8).toString('base64url')}`;
      const isOwner = isAdminToken(req) || userId === session.ownerId;

      // Determine the resource ARN to scope the participant token to
      const scopeArn = (session.claimedResources && session.claimedResources.stageId)
        || (session.claimedResources && session.claimedResources.channelArn)
        || session.id;

      if (isOwner || !session.requireApproval) {
        // Full access — PUBLISH+SUBSCRIBE, 12h TTL
        const ttlSeconds = 12 * 3600;
        const token = signParticipant({ arn: scopeArn, role: 'publisher', ttlSeconds });
        const expirationTime = new Date(Date.now() + ttlSeconds * 1000).toISOString();
        return res.json({ status: 'joined', token, participantId, expirationTime });
      }

      // Requires approval — SUBSCRIBE-only token, 15min TTL
      const ttlSeconds = 15 * 60;
      const token = signParticipant({ arn: scopeArn, role: 'subscriber', ttlSeconds });
      const expirationTime = new Date(Date.now() + ttlSeconds * 1000).toISOString();

      // Record lobby request
      if (lobbyStore) {
        await lobbyStore.addRequest({ sessionId: session.id, userId, displayName, participantId });

        // Emit lobby_update event to chat hub
        if (deps.chatHub) {
          deps.chatHub.sendSystemMessage(session.id, {
            type: 'lobby_update',
            action: 'requested',
            userId,
            displayName: displayName || userId,
            participantId,
          }).catch(() => {});
        }
      }

      return res.json({ status: 'pending', token, participantId, expirationTime });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { joinSession };
