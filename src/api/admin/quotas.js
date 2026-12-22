// Admin API for per-tenant quota overrides (Block 23).
//
//   GET    /api/admin/quotas               - ADMIN_TOKEN (read-only list)
//   GET    /api/admin/quotas/:accountId    - ADMIN_TOKEN (read-only single)
//   PUT    /api/admin/quotas/:accountId    - OPS_TOKEN   (write: set override)
//   POST   /api/admin/quotas/:accountId/reset - OPS_TOKEN (write: flush quota counters)
//   DELETE /api/admin/quotas/:accountId    - OPS_TOKEN   (write: remove override)
//
// OPS_TOKEN falls back to ADMIN_TOKEN when OPS_TOKEN is unset (backward-compat).
// See src/auth/opsAuth.js for the two-tier token scheme.
//
// When no AccountLimitsService is wired into `deps.accountLimits`, every
// endpoint returns 503. This keeps the surface predictable in single-tenant
// or no-Redis deployments where per-account overrides aren't available.

'use strict';

const adminAuth = require('../../auth/adminAuth');
const opsAuth = require('../../auth/opsAuth');
const log = require('../../log').child({ subsystem: 'admin-quotas' });

function ensureService(deps, res) {
  if (!deps || !deps.accountLimits) {
    res.status(503).json({ error: 'account-limits service not wired' });
    return null;
  }
  return deps.accountLimits;
}

function sanitizeBody(body) {
  if (!body || typeof body !== 'object') return {};
  const out = {};
  if (body.maxConcurrentStreams !== undefined) out.maxConcurrentStreams = body.maxConcurrentStreams;
  if (body.maxViewersPerChannel !== undefined) out.maxViewersPerChannel = body.maxViewersPerChannel;
  return out;
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();

  // GET /api/admin/quotas - list all account overrides (read-only → ADMIN_TOKEN)
  r.get('/', adminAuth, async (_req, res) => {
    const svc = ensureService(deps, res);
    if (!svc) return;
    try {
      const all = await svc.getAll();
      const accounts = Object.entries(all).map(([accountId, limits]) => ({
        accountId,
        ...limits
      }));
      res.json({ accounts });
    } catch (err) {
      log.error({ err: err.message }, 'GET /quotas failed');
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/admin/quotas/:accountId (read-only → ADMIN_TOKEN)
  r.get('/:accountId', adminAuth, async (req, res) => {
    const svc = ensureService(deps, res);
    if (!svc) return;
    try {
      const limits = await svc.getLimits(req.params.accountId);
      if (!limits) {
        return res.status(404).json({ error: 'no override configured', accountId: req.params.accountId });
      }
      res.json({ accountId: req.params.accountId, ...limits });
    } catch (err) {
      log.error({ err: err.message, accountId: req.params.accountId }, 'GET /quotas/:id failed');
      res.status(500).json({ error: err.message });
    }
  });

  // PUT /api/admin/quotas/:accountId (write → OPS_TOKEN)
  r.put('/:accountId', opsAuth, async (req, res) => {
    const svc = ensureService(deps, res);
    if (!svc) return;
    const accountId = req.params.accountId;
    const body = sanitizeBody(req.body);
    if (body.maxConcurrentStreams === undefined && body.maxViewersPerChannel === undefined) {
      return res.status(400).json({
        error: 'at least one of maxConcurrentStreams or maxViewersPerChannel is required'
      });
    }
    try {
      const stored = await svc.setLimits(accountId, body);
      log.info({ accountId, limits: stored }, 'quota override updated');
      res.status(200).json({ accountId, ...(stored || {}) });
    } catch (err) {
      log.error({ err: err.message, accountId }, 'PUT /quotas/:id failed');
      res.status(400).json({ error: err.message });
    }
  });

  // POST /api/admin/quotas/:accountId/reset
  //
  // W5 — emergency drain for leaked counters. Wipes `quota:streams:<account>`,
  // the account's stream slots, and ALL viewer keys (`quota:viewers:*`,
  // `quota:viewer-slots:*`) via SCAN + DEL. Operators reach for this when
  // the auto-decrement (observer.close) or TTL backstop have both failed and the account is stuck at MAX_CONCURRENT_STREAMS / 429s. SCAN
  // is non-blocking — DEL is per-batch so a large key set doesn't stall
  // Redis. Returns { resetCount } for visibility.
  // POST /api/admin/quotas/:accountId/reset (write: flush counters → OPS_TOKEN)
  r.post('/:accountId/reset', opsAuth, async (req, res) => {
    const accountId = req.params.accountId;
    const redisMesh = deps && deps.redisMesh;
    if (!redisMesh || !redisMesh.connected || !redisMesh.client) {
      return res.status(503).json({ error: 'redis not connected' });
    }
    const client = redisMesh.client;
    let resetCount = 0;
    try {
      // Stream keys: the plain counter and the publisher-slot set with its
      // owner hash (src/services/quotaEnforcer.js). Slots still held by a
      // live session are dropped too; the holding pod stops refreshing them
      // once it sees they are gone.
      for (const key of [`quota:streams:${accountId}`, `quota:stream-slots:${accountId}`, `quota:stream-slot-owners:${accountId}`]) {
        try {
          const removed = await client.del(key);
          if (removed) resetCount += removed;
        } catch (err) {
          log.warn({ err: err.message, accountId, key }, 'reset: del stream key failed');
        }
      }

      // Viewer keys: SCAN cursor-loop, DEL each batch. The node-redis v4 API
      // exposes `scanIterator` for this; fall back to manual SCAN when not
      // available (older clients, ioredis-compat shims).
      // Two families: the plain counters and the per-viewer sets. Viewers still
      // connected re-enter their set at the holding pod's next refresh (30 s).
      for (const pattern of ['quota:viewers:*', 'quota:viewer-slots:*']) {
        if (typeof client.scanIterator === 'function') {
          const iter = client.scanIterator({ MATCH: pattern, COUNT: 100 });
          const batch = [];
          for await (const key of iter) {
            // node-redis v5 yields a batch of keys per step, v4 one key.
            batch.push(...[].concat(key));
            if (batch.length >= 100) {
              try { resetCount += await client.del(batch); } catch (_) {}
              batch.length = 0;
            }
          }
          if (batch.length) {
            try { resetCount += await client.del(batch); } catch (_) {}
          }
        } else if (typeof client.scan === 'function') {
          let cursor = '0';
          do {
            const reply = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
            // node-redis v4 returns { cursor, keys }; ioredis returns [cursor, keys[]].
            let keys;
            if (Array.isArray(reply)) {
              cursor = String(reply[0]);
              keys = reply[1] || [];
            } else {
              cursor = String(reply.cursor);
              keys = reply.keys || [];
            }
            if (keys.length) {
              try { resetCount += await client.del(keys); } catch (_) {}
            }
          } while (cursor !== '0');
        } else {
          return res.status(503).json({ error: 'redis client missing SCAN support' });
        }
      }
      log.warn({ accountId, resetCount }, 'admin quota reset');
      res.status(200).json({ accountId, resetCount });
    } catch (err) {
      log.error({ err: err.message, accountId }, 'POST /quotas/:id/reset failed');
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/admin/quotas/:accountId (write → OPS_TOKEN)
  r.delete('/:accountId', opsAuth, async (req, res) => {
    const svc = ensureService(deps, res);
    if (!svc) return;
    try {
      await svc.deleteLimits(req.params.accountId);
      log.info({ accountId: req.params.accountId }, 'quota override removed');
      res.status(200).json({ accountId: req.params.accountId, deleted: true });
    } catch (err) {
      log.error({ err: err.message, accountId: req.params.accountId }, 'DELETE /quotas/:id failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
