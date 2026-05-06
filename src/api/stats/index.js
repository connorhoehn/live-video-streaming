const express = require('express');
const getStats = require('./getStats');

module.exports = (dependencies) => {
  const router = express.Router();
  router.get('/', getStats(dependencies));

  router.get('/node', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.nodeStats);
  });

  router.get('/transport', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.transportStats);
  });

  router.get('/router', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.routerStats);
  });

  return router;
};
