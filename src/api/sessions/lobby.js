'use strict';

// Lobby endpoints (owner-only):
//   GET  /api/sessions/:id/lobby                        — list pending requests
//   POST /api/sessions/:id/lobby/:userId/approve        — approve + mint PUBLISH+SUBSCRIBE token
//   POST /api/sessions/:id/lobby/:userId/deny           — deny + remove from lobby

const { sign: signParticipant } = require('../../auth/participantTokens');
const { requireOwner } = require('./auth');

function getLobby(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, lobbyStore } = deps;
      if (!sessionStore || !lobbyStore) return res.status(503).json({ error: 'lobby unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const requests = await lobbyStore.listRequests(session.id);
      res.json({ requests });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function approveLobby(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, lobbyStore } = deps;
      if (!sessionStore || !lobbyStore) return res.status(503).json({ error: 'lobby unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { userId } = req.params;
      const request = await lobbyStore.getRequest(session.id, userId);
      if (!request) return res.status(404).json({ error: 'lobby request not found' });

      const scopeArn = (session.claimedResources && session.claimedResources.stageId)
        || (session.claimedResources && session.claimedResources.channelArn)
        || session.id;

      const ttlSeconds = 12 * 3600;
      const token = signParticipant({ arn: scopeArn, role: 'publisher', ttlSeconds });
      const expirationTime = new Date(Date.now() + ttlSeconds * 1000).toISOString();

      await lobbyStore.updateStatus(session.id, userId, 'approved');

      // Notify via chat hub
      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'lobby_update',
          action: 'approved',
          userId,
        }).catch(() => {});
      }

      res.json({ status: 'approved', token, participantId: request.participantId, expirationTime });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function denyLobby(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, lobbyStore } = deps;
      if (!sessionStore || !lobbyStore) return res.status(503).json({ error: 'lobby unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { userId } = req.params;
      const request = await lobbyStore.getRequest(session.id, userId);
      if (!request) return res.status(404).json({ error: 'lobby request not found' });

      await lobbyStore.updateStatus(session.id, userId, 'denied');
      await lobbyStore.removeRequest(session.id, userId);

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'lobby_update',
          action: 'denied',
          userId,
        }).catch(() => {});
      }

      res.json({ status: 'denied', userId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getLobby, approveLobby, denyLobby };
