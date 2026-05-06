'use strict';

// POST /api/me/data-export         → 202 { jobId }
// GET  /api/me/data-export/:jobId  → { status, downloadUrl? }
// GET  /api/me/data-export/:jobId/download → 302 to file or 404

const { resolveOwnerId } = require('../sessions/auth');
const { createJob, getJob, runExport } = require('../../workers/data-export');

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '4kb' }));

  r.post('/', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const userId = await resolveOwnerId(req);
      if (!userId) return res.status(401).json({ error: 'auth required' });

      const jobId = await createJob(redis, userId);

      // Run async — don't await
      runExport({ redis, jobId, userId, sessionStore: deps.sessionStore }).catch(() => {});

      res.status(202).json({ jobId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/:jobId', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const job = await getJob(redis, req.params.jobId);
      if (!job) return res.status(404).json({ error: 'not found' });

      // Verify ownership
      const userId = await resolveOwnerId(req);
      if (userId && job.userId !== userId) return res.status(403).json({ error: 'forbidden' });

      res.json({
        jobId: job.jobId,
        status: job.status,
        createdAt: job.createdAt,
        completedAt: job.completedAt || null,
        downloadUrl: job.downloadUrl || null,
        error: job.error || null,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/:jobId/download', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });
      const job = await getJob(redis, req.params.jobId);
      if (!job || job.status !== 'done') return res.status(404).json({ error: 'not ready' });

      const userId = await resolveOwnerId(req);
      if (userId && job.userId !== userId) return res.status(403).json({ error: 'forbidden' });

      const path = require('path');
      const fs = require('fs');
      const exportDir = process.env.DATA_EXPORT_DIR || '/tmp/data-exports';
      const zipPath = path.join(exportDir, `${req.params.jobId}.zip`);
      if (!fs.existsSync(zipPath)) return res.status(404).json({ error: 'file not found' });

      res.download(zipPath, `data-export-${req.params.jobId}.zip`);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};
