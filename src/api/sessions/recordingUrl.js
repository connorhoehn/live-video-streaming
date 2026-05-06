'use strict';

// GET /api/sessions/:id/recording-download-url?format=mp4|hls  — signed URL for recording download
// Recording metadata stored by the transcode worker at:
//   recording:<sessionId>   HASH { status, mp4Key, hlsPath, size, createdAt }

const crypto = require('crypto');
const { requireOwner } = require('./auth');

const URL_TTL_SECONDS = 3600; // 1 hour

function signDownloadToken(sessionId, format, secret) {
  const expiresAt = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
  const payload = `${sessionId}:${format}:${expiresAt}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { token: `${Buffer.from(payload).toString('base64url')}.${sig}`, expiresAt };
}

function getRecordingDownloadUrl(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      // Auth: owner, or public if session visibility=public
      if (session.visibility !== 'public') {
        const owner = await requireOwner(req, session);
        if (!owner) return res.status(403).json({ error: 'forbidden' });
      }

      const format = ['mp4', 'hls'].includes(req.query.format) ? req.query.format : 'mp4';

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.status(404).json({ error: 'recording not available' });

      const rec = await redis.hGetAll(`recording:${session.id}`);
      if (!rec || rec.status !== 'available') {
        return res.status(404).json({ error: 'recording not yet finalized' });
      }

      // If storage backend has getDownloadUrl, use it
      if (deps.storageBackend && deps.storageBackend.getDownloadUrl) {
        const key = format === 'mp4' ? rec.mp4Key : rec.hlsPath;
        if (!key) return res.status(404).json({ error: `no ${format} recording available` });
        const url = await deps.storageBackend.getDownloadUrl(key, { ttlSeconds: URL_TTL_SECONDS });
        const expiresAt = new Date(Date.now() + URL_TTL_SECONDS * 1000).toISOString();
        return res.json({ url, expiresAt, format });
      }

      // Local backend: issue a signed token for the internal download endpoint
      const secret = process.env.JWT_SECRET || process.env.ADMIN_TOKEN || 'dev-secret';
      const { token, expiresAt } = signDownloadToken(session.id, format, secret);
      const base = process.env.INGEST_ENDPOINT || `http://localhost:${process.env.PORT || 3001}`;
      const url = `${base}/api/sessions/${session.id}/recording/download?token=${token}&format=${format}`;

      res.json({ url, expiresAt: new Date(expiresAt * 1000).toISOString(), format });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getRecordingDownloadUrl, signDownloadToken };
