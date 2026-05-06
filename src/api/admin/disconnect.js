'use strict';

const express = require('express');
const log = require('../../log').child({ subsystem: 'api-admin-disconnect' });

function isAuthorized(req) {
  const expected = process.env.ADMIN_TOKEN || 'admin';
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return Boolean(m && m[1] === expected);
}

module.exports = (deps) => {
  const router = express.Router();

  // DELETE /api/admin/channels/:arn/participants/:participantId
  router.delete('/channels/:arn/participants/:participantId', async (req, res) => {
    if (!isAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });

    const arn = decodeURIComponent(req.params.arn);
    const participantId = decodeURIComponent(req.params.participantId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    // Cross-pod: check if the channel lives on another node
    if (deps.clusterAdapter) {
      const scope = deps.clusterAdapter.roomScope;
      if (scope && !scope.isLocal(arn)) {
        const entity = scope.getEntity(arn);
        if (entity && entity.ownerNodeId && deps.clusterAdapter.peer) {
          try {
            const result = await deps.clusterAdapter.peer.requestPeer(
              entity.ownerNodeId,
              'sfu:admin:disconnect-participant',
              { arn, participantId, reason },
              { timeoutMs: 5000 }
            );
            return res.status(200).json(result);
          } catch (err) {
            log.warn({ err: err.message, ownerNodeId: entity.ownerNodeId }, 'cross-pod disconnect failed');
            return res.status(502).json({ error: `failed to reach ${entity.ownerNodeId}: ${err.message}` });
          }
        }
      }
    }

    // Local disconnect
    const result = await disconnectLocalParticipant(deps, arn, participantId, reason);
    res.status(result.ok ? 200 : 404).json(result);
  });

  // DELETE /api/admin/channels/:arn/users/:userId
  router.delete('/channels/:arn/users/:userId', async (req, res) => {
    if (!isAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });

    const arn = decodeURIComponent(req.params.arn);
    const userId = decodeURIComponent(req.params.userId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    // Cross-pod: forward to owner
    if (deps.clusterAdapter) {
      const scope = deps.clusterAdapter.roomScope;
      if (scope && !scope.isLocal(arn)) {
        const entity = scope.getEntity(arn);
        if (entity && entity.ownerNodeId && deps.clusterAdapter.peer) {
          try {
            const result = await deps.clusterAdapter.peer.requestPeer(
              entity.ownerNodeId,
              'sfu:admin:disconnect-user',
              { arn, userId, reason },
              { timeoutMs: 5000 }
            );
            return res.status(200).json(result);
          } catch (err) {
            log.warn({ err: err.message, ownerNodeId: entity.ownerNodeId }, 'cross-pod user disconnect failed');
            return res.status(502).json({ error: `failed to reach ${entity.ownerNodeId}: ${err.message}` });
          }
        }
      }
    }

    // Local: disconnect all transports for userId + kick from chat
    const result = await disconnectLocalUser(deps, arn, userId, reason);
    res.status(result.ok ? 200 : 404).json(result);
  });

  // Register PeerMessaging handlers for cross-pod disconnect
  if (deps.clusterAdapter && deps.clusterAdapter.peer) {
    deps.clusterAdapter.peer.onPeerRequest('sfu:admin:disconnect-participant', async (ctx) => {
      const { arn, participantId, reason } = ctx.payload;
      return disconnectLocalParticipant(deps, arn, participantId, reason);
    });

    deps.clusterAdapter.peer.onPeerRequest('sfu:admin:disconnect-user', async (ctx) => {
      const { arn, userId, reason } = ctx.payload;
      return disconnectLocalUser(deps, arn, userId, reason);
    });
  }

  return router;
};

async function disconnectLocalParticipant(deps, arn, participantId, reason) {
  const tm = deps.transportManager;
  if (!tm || typeof tm.getTransportsByParticipant !== 'function') {
    return { ok: false, error: 'transportManager not available' };
  }

  const byParticipant = tm.getTransportsByParticipant();
  const targets = byParticipant[participantId] || [];

  if (targets.length === 0) {
    return { ok: false, error: 'participant not found', arn, participantId };
  }

  let closed = 0;
  for (const t of targets) {
    try {
      const ok = await tm.closeTransport(t.id);
      if (ok) closed++;
    } catch (err) {
      log.warn({ transportId: t.id, err: err.message }, 'close transport failed');
    }
  }

  log.info({ arn, participantId, closed, reason }, 'participant disconnected');
  return { ok: true, arn, participantId, transportsClosed: closed, transportsAttempted: targets.length, reason };
}

async function disconnectLocalUser(deps, arn, userId, reason) {
  const tm = deps.transportManager;
  let transportsClosed = 0;

  // Close all transports belonging to this userId
  if (tm && typeof tm.getTransportsByParticipant === 'function') {
    const byParticipant = tm.getTransportsByParticipant();
    for (const [pid, transports] of Object.entries(byParticipant)) {
      // Match participantIds that contain the userId (e.g., 'whip-userId-123')
      if (pid.includes(userId)) {
        for (const t of transports) {
          try {
            const ok = await tm.closeTransport(t.id);
            if (ok) transportsClosed++;
          } catch (_) {}
        }
      }
    }
  }

  // Disconnect from chat
  let chatDisconnected = false;
  if (deps.chatHub && typeof deps.chatHub.disconnectUser === 'function') {
    try {
      await deps.chatHub.disconnectUser({ arn, userId, reason });
      chatDisconnected = true;
    } catch (_) {}
  }

  log.info({ arn, userId, transportsClosed, chatDisconnected, reason }, 'user disconnected');
  return { ok: true, arn, userId, transportsClosed, chatDisconnected, reason };
}
