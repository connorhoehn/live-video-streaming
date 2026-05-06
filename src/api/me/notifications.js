'use strict';

// GET  /api/me/notifications?cursor=&limit=&unreadOnly=true
// POST /api/me/notifications/read  { ids: [] | "all" }
//
// Real-time push: whenever a notification is created for a user the caller
// should also publish to Redis channel `user:<userId>:notifications` with
// the notification JSON so connected WS clients receive it immediately.

const { listNotifications, markRead, markAllRead, unreadCount } = require('../../services/notificationService');
const { resolveOwnerId } = require('../sessions/auth');

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  r.get('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const { cursor, limit, unreadOnly } = req.query;
      const result = await listNotifications(redis, userId, {
        cursor: cursor || null,
        limit: limit ? parseInt(limit, 10) : 20,
        unreadOnly: unreadOnly === 'true',
      });
      const count = await unreadCount(redis, userId);
      res.json({ ...result, unreadCount: count });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/read', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const { ids } = req.body || {};
      if (ids === 'all') {
        await markAllRead(redis, userId);
      } else if (Array.isArray(ids) && ids.length) {
        await markRead(redis, userId, ids);
      } else {
        return res.status(400).json({ error: 'ids required (array or "all")' });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
