'use strict';

// Group CRUD API (hub#1202).
// POST   /api/groups { name, memberUserIds[] }
// GET    /api/groups
// GET    /api/groups/:id
// POST   /api/groups/:id/members { userIds[] }
// DELETE /api/groups/:id/members/:userId

const { resolveOwnerId } = require('../sessions/auth');

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '16kb' }));

  const svc = () => deps.groupService;

  function requireSvc(res) {
    if (!svc()) { res.status(503).json({ error: 'group service unavailable' }); return false; }
    return true;
  }

  // POST /api/groups
  r.post('/', async (req, res) => {
    try {
      if (!requireSvc(res)) return;
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const { name, memberUserIds } = req.body || {};
      if (!name) return res.status(400).json({ error: 'name required' });
      const group = await svc().create({ name, ownerId, memberUserIds: memberUserIds || [] });
      res.status(201).json(group);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/groups
  r.get('/', async (req, res) => {
    try {
      if (!requireSvc(res)) return;
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const groups = await svc().listByOwner(ownerId);
      res.json({ groups });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/groups/:id
  r.get('/:id', async (req, res) => {
    try {
      if (!requireSvc(res)) return;
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const group = await svc().get(req.params.id);
      if (!group) return res.status(404).json({ error: 'not found' });
      if (group.ownerId !== ownerId) return res.status(403).json({ error: 'forbidden' });
      res.json(group);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/groups/:id/members { userIds[] }
  r.post('/:id/members', async (req, res) => {
    try {
      if (!requireSvc(res)) return;
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const group = await svc().get(req.params.id);
      if (!group) return res.status(404).json({ error: 'not found' });
      if (group.ownerId !== ownerId) return res.status(403).json({ error: 'forbidden' });
      const { userIds } = req.body || {};
      if (!Array.isArray(userIds) || !userIds.length) return res.status(400).json({ error: 'userIds[] required' });
      const added = await svc().addMembers(req.params.id, userIds);
      res.json({ added });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/groups/:id/members/:userId
  r.delete('/:id/members/:userId', async (req, res) => {
    try {
      if (!requireSvc(res)) return;
      const ownerId = await resolveOwnerId(req);
      if (!ownerId) return res.status(401).json({ error: 'auth required' });
      const group = await svc().get(req.params.id);
      if (!group) return res.status(404).json({ error: 'not found' });
      if (group.ownerId !== ownerId) return res.status(403).json({ error: 'forbidden' });
      await svc().removeMember(req.params.id, req.params.userId);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
