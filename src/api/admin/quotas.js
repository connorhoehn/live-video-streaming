// Admin API for per-tenant quota overrides (Block 23).
//
// All endpoints require the admin Bearer token (mirrors src/api/admin/cleanup.js):
//
//   GET    /api/admin/quotas               - list all configured accounts + overrides
//   GET    /api/admin/quotas/:accountId    - single account override (or null)
//   PUT    /api/admin/quotas/:accountId    - body { maxConcurrentStreams?, maxViewersPerChannel? }
//   DELETE /api/admin/quotas/:accountId    - remove override (falls back to env default)
//
// When no AccountLimitsService is wired into `deps.accountLimits`, every
// endpoint returns 503. This keeps the surface predictable in single-tenant
// or no-Redis deployments where per-account overrides aren't available.

'use strict';

const adminAuth = require('../../auth/adminAuth');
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
  r.use(adminAuth);

  // GET /api/admin/quotas - list all account overrides
  r.get('/', async (_req, res) => {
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

  // GET /api/admin/quotas/:accountId
  r.get('/:accountId', async (req, res) => {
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

  // PUT /api/admin/quotas/:accountId
  r.put('/:accountId', async (req, res) => {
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

  // DELETE /api/admin/quotas/:accountId
  r.delete('/:accountId', async (req, res) => {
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
