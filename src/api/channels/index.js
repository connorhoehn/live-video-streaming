const express = require('express');
const channelTransports = require('./transports');
const whipHandler = require('./whip');
const whepHandler = require('./whep');

module.exports = (deps) => {
  const { channelStore } = deps;
  const r = express.Router();

  // WHIP: raw SDP body
  r.post('/:arn/whip', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whipHandler(deps));
  // WHEP: raw SDP body
  r.post('/:arn/whep', express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), whepHandler(deps));

  r.post('/', async (req, res) => {
    try {
      const channel = await channelStore.create({ name: req.body && req.body.name });
      res.status(201).json(channel);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/', async (req, res) => {
    try { res.json(await channelStore.list()); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/:arn', async (req, res) => {
    try {
      const ch = await channelStore.get(decodeURIComponent(req.params.arn));
      if (!ch) return res.status(404).json({ error: 'not found' });
      res.json(ch);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.delete('/:arn', async (req, res) => {
    try {
      const ok = await channelStore.delete(decodeURIComponent(req.params.arn));
      if (!ok) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/:arn/keys/rotate', async (req, res) => {
    try {
      const ch = await channelStore.rotateKey(decodeURIComponent(req.params.arn));
      if (!ch) return res.status(404).json({ error: 'not found' });
      res.json(ch);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Channel-scoped media transport API (mediasoup-client compatible).
  r.use('/:arn', channelTransports(deps));

  return r;
};
