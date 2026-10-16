// Admin channel reaper: prune channels that no live pod has claimed
// ownership of for longer than `olderThan`.
//
// Authoritative liveness signal is the fenced channel-owner lease, read via
// ChannelRouter.readLeaseOwner (FencedLeaseStore). No lease
// means no pod is holding ownership — combined with `channel.createdAt
// > olderThan` it's a strong "ghost" signal.
//
//   GET  /api/admin/channels/prune        → list candidates (no mutation)
//   POST /api/admin/channels/prune        → delete the candidates
//
// Body / query params:
//   olderThanSec  number   default 14400 (4h)
//   dryRun        bool     POST only; if true, equivalent to GET
//   limit         number   cap deletions per call (default 500)
//
// Auth: GET /prune (dry-run, read-only) → ADMIN_TOKEN.
//       POST /prune (channel deletion) → OPS_TOKEN (falls back to ADMIN_TOKEN if unset).
// See src/auth/opsAuth.js for the two-tier token scheme.

const log = require('../../log').child({ subsystem: 'admin-channels' });
const adminAuth = require('../../auth/adminAuth');
const opsAuth = require('../../auth/opsAuth');

function parseOlderThanSec(value, fallback = 14400) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

async function findGhostChannels(deps, { olderThanSec, limit }) {
  const { channelStore } = deps;
  if (!channelStore || !channelStore.redis || !channelStore.redis.client) {
    throw new Error('channelStore.redis not available');
  }
  const { channelRouter } = deps;

  const channels = await channelStore.list().catch(() => []);
  const cutoff = Date.now() - olderThanSec * 1000;

  const candidates = [];
  const kept = [];

  for (const ch of channels) {
    const arn = ch.arn;
    if (!arn) continue;

    const createdAtMs = ch.createdAt ? Date.parse(ch.createdAt) : NaN;
    const ageOk = Number.isFinite(createdAtMs) && createdAtMs < cutoff;
    if (!ageOk) {
      kept.push({ arn, reason: 'too-young', createdAt: ch.createdAt });
      continue;
    }

    // Liveness check: any pod claimed ownership in the last 60s?
    // Fail-safe: if redis is unreachable we can't confirm absence of an
    // owner, so we KEEP the channel rather than prune blind.
    let owner = null;
    let redisErr = null;
    try {
      if (!channelRouter || typeof channelRouter.readLeaseOwner !== 'function') {
        throw new Error('channelRouter not available');
      }
      owner = await channelRouter.readLeaseOwner(arn);
    } catch (e) { redisErr = e; }

    if (redisErr) {
      kept.push({ arn, reason: 'redis-unavailable', error: redisErr.message });
      continue;
    }

    if (owner) {
      kept.push({ arn, reason: 'has-owner', owner: owner.nodeId || owner.owner });
      continue;
    }

    candidates.push({
      arn,
      name: ch.name,
      createdAt: ch.createdAt,
      ageSec: Math.round((Date.now() - createdAtMs) / 1000),
    });
    if (candidates.length >= limit) break;
  }

  return { candidates, kept };
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();

  // GET /prune — read-only dry-run; requires ADMIN_TOKEN.
  r.get('/prune', adminAuth, async (req, res) => {
    try {
      const olderThanSec = parseOlderThanSec(req.query.olderThanSec);
      const limit = Math.max(1, Math.min(5000, Number(req.query.limit) || 500));
      const { candidates, kept } = await findGhostChannels(deps, { olderThanSec, limit });
      res.json({ dryRun: true, olderThanSec, candidates, keptCount: kept.length });
    } catch (e) {
      log.error({ err: e.message }, 'channels/prune GET failed');
      res.status(500).json({ error: e.message });
    }
  });

  // POST /prune — channel deletion mutation; requires OPS_TOKEN (or ADMIN_TOKEN fallback).
  r.post('/prune', opsAuth, express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const body = req.body || {};
      const olderThanSec = parseOlderThanSec(body.olderThanSec ?? req.query.olderThanSec);
      const limit = Math.max(1, Math.min(5000, Number(body.limit ?? req.query.limit) || 500));
      const dryRun = body.dryRun === true || req.query.dryRun === 'true';

      const { candidates, kept } = await findGhostChannels(deps, { olderThanSec, limit });
      if (dryRun) {
        res.json({ dryRun: true, olderThanSec, candidates, keptCount: kept.length });
        return;
      }

      const deleted = [];
      const failed = [];
      for (const c of candidates) {
        try {
          await deps.channelStore.delete(c.arn);
          deleted.push(c);
        } catch (err) {
          failed.push({ arn: c.arn, error: err.message });
        }
      }

      log.info({ deletedCount: deleted.length, failedCount: failed.length, olderThanSec },
        'channel reaper run complete');

      res.json({
        dryRun: false,
        olderThanSec,
        deletedCount: deleted.length,
        deleted,
        failed,
        keptCount: kept.length,
      });
    } catch (e) {
      log.error({ err: e.message }, 'channels/prune POST failed');
      res.status(500).json({ error: e.message });
    }
  });

  return r;
};
