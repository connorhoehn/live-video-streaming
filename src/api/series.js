'use strict';

// POST /api/series { rrule, dtstart, sessionTemplate, ownerId }
// GET  /api/series/:id
// GET  /api/series/:id/occurrences?from=&to=
// DELETE /api/series/:id            cancel-series
// DELETE /api/series/:id/:date      cancel-one (marks in Redis set)

const { createSeries, getSeries, cancelSeries, getOccurrences } = require('../services/seriesService');

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  r.post('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const { rrule, dtstart, sessionTemplate, ownerId } = req.body || {};
      if (!rrule || typeof rrule !== 'string') return res.status(400).json({ error: 'rrule required' });
      if (!dtstart) return res.status(400).json({ error: 'dtstart required' });
      if (!ownerId) return res.status(400).json({ error: 'ownerId required' });
      const series = await createSeries(redis, { ownerId, rrule, dtstart, sessionTemplate });
      res.status(201).json(series);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/:id', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const s = await getSeries(redis, req.params.id);
      if (!s) return res.status(404).json({ error: 'not found' });
      res.json(s);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/:id/occurrences', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const result = await getOccurrences(redis, req.params.id, {
        from: req.query.from,
        to: req.query.to,
      });
      if (!result) return res.status(404).json({ error: 'not found' });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/:id', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const s = await cancelSeries(redis, req.params.id);
      if (!s) return res.status(404).json({ error: 'not found' });
      res.json(s);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
