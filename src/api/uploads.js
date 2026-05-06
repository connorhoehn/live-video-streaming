'use strict';

// Pre-recorded video upload API (hub#1258).
//
// POST /api/uploads { title, description, visibility }
//   Returns { uploadId, uploadUrl } — uploadUrl is a presigned PUT URL (S3/GCS)
//   or a local multipart endpoint `/api/uploads/:uploadId/data`.
//
// PUT /api/uploads/:uploadId/data   (multipart/form-data, field: file)
//   Local-mode upload: accepts the file and enqueues transcode job.
//
// GET /api/videos/:id
//   Returns video record: { id, title, description, visibility, status, hlsUrl, mp4Url, posterUrl }

const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'api-uploads' });

const UPLOAD_KEY = (id) => `upload:${id}`;
const VIDEO_KEY = (id) => `video:${id}`;
const VIDEOS_SET = 'videos:all';

function isAuth(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return !!(m && m[1]);
}

function resolveUserId(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
  return m ? m[1].slice(0, 64) : null;
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(express.json({ limit: '8kb' }));

  // Create upload record + return upload URL
  r.post('/', async (req, res) => {
    try {
      if (!isAuth(req)) return res.status(401).json({ error: 'auth required' });
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const { title = '', description = '', visibility = 'public' } = req.body || {};
      if (!['public', 'unlisted', 'private'].includes(visibility)) {
        return res.status(400).json({ error: 'visibility must be public|unlisted|private' });
      }

      const uploadId = crypto.randomBytes(12).toString('hex');
      const ownerId = resolveUserId(req);
      const record = {
        uploadId, ownerId, title, description, visibility,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      await redis.hSet(UPLOAD_KEY(uploadId), record);

      // Presigned URL: try storage backend, fall back to local endpoint
      let uploadUrl = `${req.protocol}://${req.get('host')}/api/uploads/${uploadId}/data`;
      const { createBackend } = require('../storage');
      const backend = deps.storageBackend || createBackend({
        destination: process.env.STORAGE_BACKEND || 'local',
        outputDir: deps.recordingDir || '/tmp/recordings',
      });
      if (backend.getUploadUrl) {
        try {
          uploadUrl = await backend.getUploadUrl(`uploads/${uploadId}/source`, { ttlSeconds: 3600 });
        } catch { /* fall through to local */ }
      }

      res.status(201).json({ uploadId, uploadUrl });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Local-mode binary upload (multipart or raw body)
  r.put('/:uploadId/data', async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(503).json({ error: 'unavailable' });

      const { uploadId } = req.params;
      const meta = await redis.hGetAll(UPLOAD_KEY(uploadId)).catch(() => null);
      if (!meta || !meta.uploadId) return res.status(404).json({ error: 'upload not found' });

      // Save raw body to local path
      const fs = require('fs');
      const path = require('path');
      const outDir = path.join(deps.recordingDir || '/tmp/recordings', 'uploads', uploadId);
      fs.mkdirSync(outDir, { recursive: true });
      const sourcePath = path.join(outDir, 'source');
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(sourcePath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
      });

      // Enqueue transcode job
      const job = JSON.stringify({ uploadId, sourcePath, ...meta });
      await redis.rPush('transcode:queue', job);
      await redis.hSet(UPLOAD_KEY(uploadId), { status: 'queued', sourcePath });

      // Create video record
      const videoId = uploadId;
      await redis.hSet(VIDEO_KEY(videoId), {
        id: videoId, uploadId,
        title: meta.title || '',
        description: meta.description || '',
        visibility: meta.visibility || 'public',
        ownerId: meta.ownerId || '',
        status: 'processing',
        createdAt: meta.createdAt || new Date().toISOString(),
      });
      await redis.zAdd(VIDEOS_SET, { score: Date.now(), value: videoId });

      res.status(202).json({ uploadId, videoId, status: 'processing' });
    } catch (err) {
      log.warn({ err: err.message }, 'upload data failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
};

// GET /api/videos/:id handler (separate export for router wiring)
module.exports.videoHandler = (deps) => async (req, res) => {
  try {
    const redis = deps.redisMesh && deps.redisMesh.client;
    if (!redis) return res.status(503).json({ error: 'unavailable' });
    const video = await redis.hGetAll(VIDEO_KEY(req.params.id)).catch(() => null);
    if (!video || !video.id) return res.status(404).json({ error: 'not found' });
    // Visibility gate
    if (video.visibility === 'private') {
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      const requesterId = m ? m[1].slice(0, 64) : null;
      if (requesterId !== video.ownerId && requesterId !== (process.env.ADMIN_TOKEN || 'admin')) {
        return res.status(403).json({ error: 'private video' });
      }
    }
    res.json({
      id: video.id, uploadId: video.uploadId,
      title: video.title || '', description: video.description || '',
      visibility: video.visibility || 'public', status: video.status || 'unknown',
      ownerId: video.ownerId || '',
      hlsUrl: video.hlsUrl || null, mp4Url: video.mp4Url || null,
      posterUrl: video.posterUrl || null, vttUrl: video.vttUrl || null,
      createdAt: video.createdAt || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
