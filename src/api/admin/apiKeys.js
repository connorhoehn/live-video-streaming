'use strict';

// POST   /api/admin/api-keys          { name, scopes[] } → { keyId, key, ... }
// GET    /api/admin/api-keys          → [ { keyId, name, scopes, createdAt }, ... ]
// DELETE /api/admin/api-keys/:keyId   → 204

const log = require('../../log').child({ subsystem: 'admin-api-keys' });
const { createApiKey, revokeApiKey, listApiKeys } = require('../../auth/apiKeys');

function isAdmin(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m && m[1].trim() === (process.env.ADMIN_TOKEN || 'admin');
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '4kb' }));

  r.post('/', async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(401).json({ error: 'admin token required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const { name, scopes } = req.body || {};
      if (!name || typeof name !== 'string') {
        return res.status(400).json({ error: 'name required' });
      }
      if (scopes !== undefined && !Array.isArray(scopes)) {
        return res.status(400).json({ error: 'scopes must be an array' });
      }

      const result = await createApiKey(redis, { name, scopes: scopes || [] });
      log.info({ keyId: result.keyId, name }, 'api key created');
      res.status(201).json(result);
    } catch (err) {
      log.error({ err: err.message }, 'create api key failed');
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/', async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(401).json({ error: 'admin token required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json([]);

      const keys = await listApiKeys(redis);
      res.json(keys);
    } catch (err) {
      log.error({ err: err.message }, 'list api keys failed');
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/:keyId', async (req, res) => {
    try {
      if (!isAdmin(req)) return res.status(401).json({ error: 'admin token required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const ok = await revokeApiKey(redis, req.params.keyId);
      if (!ok) return res.status(404).json({ error: 'not found' });
      log.info({ keyId: req.params.keyId }, 'api key revoked');
      res.status(204).end();
    } catch (err) {
      log.error({ err: err.message }, 'revoke api key failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
