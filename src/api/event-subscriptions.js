'use strict';

const express = require('express');
const opsAuth = require('../auth/opsAuth');
const { validateWebhookTarget } = require('../utils/webhookTarget');

/**
 * Global event subscription API.
 * POST /api/event-subscriptions  — register a subscription
 * GET  /api/event-subscriptions  — list subscriptions
 * DELETE /api/event-subscriptions/:id — remove a subscription
 *
 * IVS equivalent: EventBridge rules that receive events for all channels.
 *
 * Auth: opsAuth on every route (OPS_TOKEN, or ADMIN_TOKEN while OPS_TOKEN is
 * unset — platform-api's webhook bootstrap sends the admin token). A
 * subscription receives every channel's events, so registering one is an
 * operator action, and so is reading or deleting them.
 *
 * Targets must be http(s) and resolve only to public addresses; internal
 * receivers are named in LVS_WEBHOOK_ALLOWED_HOSTS (see utils/webhookTarget).
 * `deps.webhookTargetLookup` overrides DNS resolution (tests).
 */
module.exports = (deps) => {
  const r = express.Router();
  const { webhookDispatcher } = deps;
  const lookup = deps.webhookTargetLookup;

  r.use(opsAuth);

  r.post('/', express.json({ limit: '4kb' }), async (req, res) => {
    if (!webhookDispatcher) return res.status(503).json({ error: 'webhooks not available' });
    const { url, filter } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url (string) required' });
    }
    const target = await validateWebhookTarget(url, lookup ? { lookup } : {});
    if (!target.ok) {
      return res.status(400).json({ error: target.reason });
    }
    const sub = webhookDispatcher.subscribe(url, filter || '*');
    res.status(201).json(sub);
  });

  r.get('/', (req, res) => {
    if (!webhookDispatcher) return res.json([]);
    res.json(webhookDispatcher.getSubscriptions());
  });

  r.delete('/:id', (req, res) => {
    if (!webhookDispatcher) return res.status(503).json({ error: 'webhooks not available' });
    const ok = webhookDispatcher.unsubscribe(req.params.id);
    if (!ok) return res.status(404).json({ error: 'subscription not found' });
    res.status(204).end();
  });

  return r;
};
