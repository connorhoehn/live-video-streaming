// Admin channel reaper: prune channels that no live pod has claimed
// ownership of for longer than `olderThan`.
//
// Authoritative liveness signal is the `channel:owner:<arn>` Redis key
// written by channelOwnership.js with a 60s TTL on every WHIP heartbeat.
// Absence of that key means no pod has had an active publisher for the
// channel in the last minute — combined with `channel.createdAt > olderThan`
// it's a strong "ghost" signal.
//
//   GET  /api/admin/channels/prune        → list candidates (no mutation)
//   POST /api/admin/channels/prune        → delete the candidates
//
// Body / query params:
//   olderThanSec  number   default 14400 (4h)
//   dryRun        bool     POST only; if true, equivalent to GET
//   limit         number   cap deletions per call (default 500)
//
// Auth: Bearer ADMIN_TOKEN (env or default 'admin') — same posture as
// every other handler under src/api/admin/.

const log = require('../../log').child({ subsystem: 'admin-channels' });

function adminAuth(req, res, next) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  const tok = m && m[1].trim();
  if (tok !== (process.env.ADMIN_TOKEN || 'admin')) {
    return res.status(401).json({ error: 'admin token required' });
  }
  next();
}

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
  const redis = channelStore.redis.client;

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
    let owner = null;
    try { owner = await redis.get(`channel:owner:${arn}`); }
    catch (_) { /* treat unreachable redis as "kept" — fail safe */ }

    if (owner) {
      kept.push({ arn, reason: 'has-owner', owner });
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
  r.use(adminAuth);

  // GET = dry-run preview. Same query params as POST except `dryRun` is implied.
  r.get('/prune', async (req, res) => {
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

  r.post('/prune', express.json({ limit: '4kb' }), async (req, res) => {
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
