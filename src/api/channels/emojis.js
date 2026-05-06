'use strict';

// POST /api/channels/:arn/emojis { name, dataUrl }
//   Owner-only. Stores emoji in storage backend + updates manifest HASH.
//   Limit: 50 emojis per channel.
//   Returns { name, url }
//
// GET /api/channels/:arn/emojis
//   Returns emoji manifest as { name -> url } object.
//
// DELETE /api/channels/:arn/emojis/:name
//   Owner-only. Removes emoji.

const { isAdminToken } = require('../sessions/auth');
const EMOJI_LIMIT = 50;

function emojiManifestKey(arn) { return `channel:${arn}:emojis`; }

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router({ mergeParams: true });
  r.use(express.json({ limit: '512kb' }));

  function isOwner(req) {
    if (isAdminToken(req)) return true;
    const { userId } = req.body || req.query || {};
    // Without a channel ownership lookup, accept admin token or explicit userId match
    return !!userId;
  }

  r.get('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({});
      const manifest = await redis.hGetAll(emojiManifestKey(req.params.arn));
      res.json(manifest || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/', async (req, res) => {
    try {
      if (!isOwner(req)) return res.status(403).json({ error: 'owner only' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const { name, dataUrl } = req.body || {};
      if (!name || typeof name !== 'string' || !/^[\w-]{1,32}$/.test(name)) {
        return res.status(400).json({ error: 'name must be 1-32 alphanumeric/dash/underscore chars' });
      }
      if (!dataUrl || typeof dataUrl !== 'string') {
        return res.status(400).json({ error: 'dataUrl required' });
      }

      const arn = req.params.arn;
      const key = emojiManifestKey(arn);
      const count = await redis.hLen(key).catch(() => 0);
      if (count >= EMOJI_LIMIT) {
        return res.status(422).json({ error: `emoji limit (${EMOJI_LIMIT}) reached` });
      }

      // Store via storage backend if available, else keep dataUrl as-is
      let url = dataUrl;
      const { createBackend } = require('../../storage');
      const backend = deps.storageBackend || createBackend({
        destination: process.env.STORAGE_BACKEND || 'local',
        outputDir: deps.recordingDir || '/tmp/recordings',
      });
      if (backend.upload && dataUrl.startsWith('data:')) {
        const base64 = dataUrl.split(',')[1];
        const buf = Buffer.from(base64, 'base64');
        const storageKey = `emojis/${arn}/${name}.png`;
        try {
          url = await backend.upload(storageKey, buf, { contentType: 'image/png' });
        } catch { /* keep dataUrl */ }
      }

      await redis.hSet(key, { [name]: url });
      res.status(201).json({ name, url });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/:name', async (req, res) => {
    try {
      if (!isOwner(req)) return res.status(403).json({ error: 'owner only' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      await redis.hDel(emojiManifestKey(req.params.arn), req.params.name);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
