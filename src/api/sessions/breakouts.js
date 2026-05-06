'use strict';

// POST /api/sessions/:id/breakouts  { count, assignmentMode, timeLimitMinutes? }
//   Owner-only. Spawns N breakout rooms, emits breakout_started chat event.
//   Returns { rooms: [...], config }
//
// POST /api/sessions/:id/breakouts/end
//   Owner-only. Ends all breakout rooms, emits breakout_ended.
//   Returns { endedAt }
//
// GET  /api/sessions/:id/breakouts
//   Returns current breakout state for the session.

const { isAdminToken } = require('./auth');
const { startBreakouts, endBreakouts, getBreakoutState } = require('../../services/breakoutService');

module.exports = function breakoutRoutes(deps) {
  const express = require('express');
  const r = express.Router({ mergeParams: true });
  r.use(express.json({ limit: '8kb' }));

  function assertOwner(req, session) {
    if (isAdminToken(req)) return true;
    const { userId } = req.body || req.query || {};
    return userId && userId === session.ownerId;
  }

  r.get('/', async (req, res) => {
    try {
      const { sessionStore, redisMesh } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });
      const redis = redisMesh && redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'redis unavailable' });
      const state = await getBreakoutState(redis, req.params.id);
      if (!state) return res.status(404).json({ error: 'no active breakouts' });
      res.json(state);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/', async (req, res) => {
    try {
      const { sessionStore, redisMesh, chatHub } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });
      if (!assertOwner(req, session)) return res.status(403).json({ error: 'owner only' });
      if (session.status !== 'LIVE') return res.status(409).json({ error: `session is ${session.status}` });

      const { count, assignmentMode, timeLimitMinutes, participantIds } = req.body || {};
      const roomCount = Math.max(2, Math.min(20, parseInt(count, 10) || 2));
      const timeLimitMs = timeLimitMinutes ? parseInt(timeLimitMinutes, 10) * 60_000 : null;
      const mode = ['random', 'host-pick'].includes(assignmentMode) ? assignmentMode : 'random';

      const redis = redisMesh && redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'redis unavailable' });

      const result = await startBreakouts(redis, {
        parentId: req.params.id,
        count: roomCount,
        assignmentMode: mode,
        timeLimitMs,
        participantIds: Array.isArray(participantIds) ? participantIds : [],
      });

      if (chatHub) {
        chatHub.sendSystemMessage(req.params.id, {
          type: 'breakout_started',
          count: roomCount,
          assignmentMode: mode,
          timeLimitMinutes: timeLimitMinutes || null,
          rooms: result.rooms.map(r => ({ roomId: r.roomId, roomName: r.roomName, assignedUserIds: r.assignedUserIds })),
        }).catch(() => {});
      }

      // Auto-end timer
      if (timeLimitMs) {
        setTimeout(async () => {
          try {
            const state = await getBreakoutState(redis, req.params.id);
            if (state && !state.endedAt) {
              await endBreakouts(redis, req.params.id);
              if (chatHub) chatHub.sendSystemMessage(req.params.id, { type: 'breakout_ended', reason: 'time_limit' }).catch(() => {});
            }
          } catch { /* ignore */ }
        }, timeLimitMs);
      }

      res.status(201).json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/end', async (req, res) => {
    try {
      const { sessionStore, redisMesh, chatHub } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'unavailable' });
      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });
      if (!assertOwner(req, session)) return res.status(403).json({ error: 'owner only' });

      const redis = redisMesh && redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'redis unavailable' });

      const result = await endBreakouts(redis, req.params.id);

      if (chatHub) {
        chatHub.sendSystemMessage(req.params.id, { type: 'breakout_ended', reason: 'host' }).catch(() => {});
      }

      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
