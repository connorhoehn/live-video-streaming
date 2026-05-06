'use strict';

// POST   /api/me/blocks { userId }    → 200
// DELETE /api/me/blocks/:userId       → 204
// GET    /api/me/blocks               → [ userId, ... ]
//
// Identifies the calling user via JWT sub. Requires a valid participant JWT.

const { blockUser, unblockUser, listBlocked } = require('../../services/blockListService');
const { resolveOwnerId } = require('../sessions/auth');

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '4kb' }));

  r.get('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const blocked = await listBlocked(redis, ownerId);
      res.json(blocked);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const { userId } = req.body || {};
      if (!userId || typeof userId !== 'string') return res.status(400).json({ error: 'userId required' });
      if (userId === ownerId) return res.status(400).json({ error: 'cannot block yourself' });
      await blockUser(redis, ownerId, userId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/:userId', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      await unblockUser(redis, ownerId, req.params.userId);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
