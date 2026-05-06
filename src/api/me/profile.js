'use strict';

// GET  /api/me/profile         — return { displayName, avatar, bio }
// PUT  /api/me/profile         — update profile fields
// GET  /api/me/preferences     — return { emailNotifications, pushNotifications }
// PUT  /api/me/preferences     — update notification prefs

const { resolveOwnerId } = require('../sessions/auth');

const PROFILE_KEY = (uid) => `user:profile:${uid}`;
const ALLOWED_PROFILE = ['displayName', 'avatar', 'bio', 'email'];
const ALLOWED_PREFS = ['emailNotifications', 'pushNotifications'];

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '64kb' }));

  r.get('/profile', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ displayName: '', avatar: '', bio: '' });
      const raw = await redis.hGetAll(PROFILE_KEY(userId)).catch(() => ({}));
      res.json({
        displayName: raw.displayName || '',
        avatar: raw.avatar || '',
        bio: raw.bio || '',
        email: raw.email || '',
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  r.put('/profile', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const body = req.body || {};
      const update = {};
      for (const k of ALLOWED_PROFILE) {
        if (typeof body[k] === 'string') update[k] = body[k].slice(0, 500);
      }
      if (!Object.keys(update).length) return res.status(400).json({ error: 'no valid fields' });
      await redis.hSet(PROFILE_KEY(userId), update);
      const raw = await redis.hGetAll(PROFILE_KEY(userId));
      res.json({ displayName: raw.displayName || '', avatar: raw.avatar || '', bio: raw.bio || '', email: raw.email || '' });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  r.get('/preferences', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ emailNotifications: false, pushNotifications: true });
      const raw = await redis.hGetAll(PROFILE_KEY(userId)).catch(() => ({}));
      res.json({
        emailNotifications: raw.emailNotifications === 'true',
        pushNotifications: raw.pushNotifications !== 'false',
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  r.put('/preferences', async (req, res) => {
    try {
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const body = req.body || {};
      const update = {};
      for (const k of ALLOWED_PREFS) {
        if (typeof body[k] === 'boolean') update[k] = String(body[k]);
      }
      if (Object.keys(update).length) await redis.hSet(PROFILE_KEY(userId), update);
      const raw = await redis.hGetAll(PROFILE_KEY(userId)).catch(() => ({}));
      res.json({
        emailNotifications: raw.emailNotifications === 'true',
        pushNotifications: raw.pushNotifications !== 'false',
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  return r;
};
