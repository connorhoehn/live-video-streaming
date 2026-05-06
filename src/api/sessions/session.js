'use strict';

// Session CRUD: create, get, end
// Auth: admin token required for create/end; GET is public

const { isAdminToken, resolveOwnerId } = require('./auth');

// POST /api/sessions
function createSession(deps) {
  return async (req, res) => {
    try {
      if (!isAdminToken(req)) return res.status(401).json({ error: 'admin token required' });
      const { sessionStore, poolService } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const {
        sessionType = 'BROADCAST', ownerId, title, description, coverImageUrl,
        tags, visibility, scheduledFor, scheduledEndsAt,
        requireApproval, captionsEnabled, moderationEnabled,
      } = req.body || {};

      let session;
      try {
        session = await sessionStore.create({
          sessionType, ownerId, title, description, coverImageUrl,
          tags, category: req.body && req.body.category, visibility,
          scheduledFor, scheduledEndsAt, requireApproval, captionsEnabled, moderationEnabled,
        });
      } catch (err) {
        if (err.message.includes('required') || err.message.includes('invalid')) {
          return res.status(400).json({ error: err.message });
        }
        throw err;
      }

      // For BROADCAST/HANGOUT, lazily claim resources from pool
      if (session.sessionType !== 'SCHEDULED' && poolService) {
        const resources = {};
        try {
          if (session.sessionType === 'BROADCAST' || session.sessionType === 'HANGOUT') {
            resources.channelArn = await poolService.claim('CHANNEL', session.id);
          }
          if (session.sessionType === 'HANGOUT') {
            resources.stageId = await poolService.claim('STAGE', session.id);
          }
          resources.chatRoomArn = await poolService.claim('ROOM', session.id);
          await sessionStore.setClaimedResources(session.id, resources);
          session = { ...session, claimedResources: resources };
        } catch (poolErr) {
          // Pool failure is non-fatal — session created, resources claimed later
          deps._log && deps._log.warn({ err: poolErr.message }, 'pool claim failed during session create');
        }
      }

      res.status(201).json(session);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// GET /api/sessions/:id
function getSession(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });
      // Strip streamKey from public response
      const { streamKey, ...pub } = session;
      res.json(pub);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// POST /api/sessions/:id/end
function endSession(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, poolService } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const ownerId = await resolveOwnerId(req);
      if (!isAdminToken(req) && ownerId !== session.ownerId) {
        return res.status(403).json({ error: 'forbidden' });
      }

      // Transition: LIVE/CREATING/SCHEDULED → ENDED (skip ENDING for simplicity)
      const finalStatus = ['LIVE', 'ENDING'].includes(session.status) ? 'ENDED' : null;
      const cancelStatus = ['SCHEDULED', 'CREATING'].includes(session.status) ? 'CANCELLED' : null;
      const target = finalStatus || cancelStatus;
      if (!target) return res.status(409).json({ error: `cannot end session in status ${session.status}` });

      const updated = await sessionStore.setStatus(session.id, target);

      // Return pool resources
      if (poolService && session.claimedResources) {
        const { channelArn, stageId, chatRoomArn } = session.claimedResources;
        if (channelArn) await poolService.release('CHANNEL', channelArn).catch(() => {});
        if (stageId) await poolService.release('STAGE', stageId).catch(() => {});
        if (chatRoomArn) await poolService.release('ROOM', chatRoomArn).catch(() => {});
      }

      // Remove from category live index
      if (session.category) {
        const redis = deps.redisMesh && deps.redisMesh.client;
        if (redis) redis.sRem(`category:${session.category}:live`, session.id).catch(() => {});
      }

      // Emit session.ended via webhookDispatcher if available
      if (deps.webhookDispatcher && session.claimedResources && session.claimedResources.channelArn) {
        deps.webhookDispatcher.emit(session.claimedResources.channelArn, 'session.ended', { sessionId: session.id }).catch(() => {});
      }

      const { streamKey, ...pub } = updated;
      res.json(pub);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { createSession, getSession, endSession };
