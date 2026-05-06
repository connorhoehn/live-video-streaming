'use strict';

const express = require('express');

/**
 * Global event subscription API.
 * POST /api/event-subscriptions  — register a subscription
 * GET  /api/event-subscriptions  — list subscriptions
 * DELETE /api/event-subscriptions/:id — remove a subscription
 *
 * IVS equivalent: EventBridge rules that receive events for all channels.
 */
module.exports = (deps) => {
  const r = express.Router();
  const { webhookDispatcher } = deps;

  r.post('/', express.json({ limit: '4kb' }), (req, res) => {
    if (!webhookDispatcher) return res.status(503).json({ error: 'webhooks not available' });
    const { url, filter } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'url (string) required' });
    }
    try { new URL(url); } catch (_) {
      return res.status(400).json({ error: 'url must be a valid URL' });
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
