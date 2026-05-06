'use strict';

// POST   /api/me/push-subscriptions   { endpoint, keys: { p256dh, auth } }
// DELETE /api/me/push-subscriptions   { endpoint }
// GET    /api/me/push-subscriptions/vapid-public-key
//
// Subscription JSON stored in `push:subs:<userId>` Redis SET.
// Max 10 subscriptions per user (old endpoints dropped FIFO).

const { resolveOwnerId } = require('../sessions/auth');
const { SUBS_KEY } = require('../../workers/push-dispatcher');

const MAX_SUBS = 10;

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  r.get('/vapid-public-key', (_req, res) => {
    const key = process.env.VAPID_PUBLIC_KEY || '';
    res.json({ publicKey: key });
  });

  r.post('/', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { endpoint, keys } = req.body || {};
      if (!endpoint || typeof endpoint !== 'string') {
        return res.status(400).json({ error: 'endpoint required' });
      }
      if (!keys || !keys.p256dh || !keys.auth) {
        return res.status(400).json({ error: 'keys.p256dh and keys.auth required' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const subJson = JSON.stringify({ endpoint, keys });
      const key = SUBS_KEY(userId);

      // Remove duplicates (same endpoint string contained in existing entries)
      const existing = await redis.sMembers(key).catch(() => []);
      for (const s of existing) {
        try { if (JSON.parse(s).endpoint === endpoint) await redis.sRem(key, s); } catch { /* */ }
      }

      // Enforce max
      const count = await redis.sCard(key).catch(() => 0);
      if (count >= MAX_SUBS) {
        // Remove one arbitrary member
        const oldest = (await redis.sRandMember(key).catch(() => null));
        if (oldest) await redis.sRem(key, oldest).catch(() => {});
      }

      await redis.sAdd(key, subJson);
      res.status(201).json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const { endpoint } = req.body || {};
      if (!endpoint) return res.status(400).json({ error: 'endpoint required' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const key = SUBS_KEY(userId);
      const existing = await redis.sMembers(key).catch(() => []);
      for (const s of existing) {
        try { if (JSON.parse(s).endpoint === endpoint) await redis.sRem(key, s); } catch { /* */ }
      }
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
