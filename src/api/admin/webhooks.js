// Admin API for webhook deliveries that will not be retried any more.
//
//   GET  /api/admin/webhooks/dead-letters?limit=N        - ADMIN_TOKEN (read-only)
//   POST /api/admin/webhooks/dead-letters/:id/replay     - OPS_TOKEN   (redeliver)
//
// OPS_TOKEN falls back to ADMIN_TOKEN when OPS_TOKEN is unset (see
// src/auth/opsAuth.js). Entries carry the event, target URL, attempt count,
// last error and timestamps; never the signing secret.
//
// Replay removes the entry and delivers its event again with a fresh retry
// cycle (same event id and sequence, so receivers can deduplicate). A replay
// that fails again lands back in the list as a new entry.

'use strict';

const express = require('express');
const adminAuth = require('../../auth/adminAuth');
const opsAuth = require('../../auth/opsAuth');
const log = require('../../log').child({ subsystem: 'admin-webhooks' });

module.exports = (deps) => {
  const r = express.Router();

  function dispatcher(res) {
    const d = deps && deps.webhookDispatcher;
    if (!d || typeof d.listDeadLetters !== 'function') {
      res.status(503).json({ error: 'webhooks not available' });
      return null;
    }
    return d;
  }

  r.get('/dead-letters', adminAuth, async (req, res) => {
    const d = dispatcher(res);
    if (!d) return;
    try {
      const { source, entries } = await d.listDeadLetters({ limit: req.query.limit });
      res.json({ source, count: entries.length, entries, stats: { ...(d.stats || {}) } });
    } catch (err) {
      log.error({ err: err.message }, 'GET /dead-letters failed');
      res.status(500).json({ error: err.message });
    }
  });

  r.post('/dead-letters/:id/replay', opsAuth, async (req, res) => {
    const d = dispatcher(res);
    if (!d) return;
    try {
      const result = await d.replayDeadLetter(req.params.id);
      if (!result.found) return res.status(404).json({ error: 'dead letter not found' });
      log.info({ id: req.params.id, outcome: result.outcome }, 'dead letter replayed');
      res.json({ id: req.params.id, outcome: result.outcome });
    } catch (err) {
      log.error({ err: err.message, id: req.params.id }, 'replay failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
