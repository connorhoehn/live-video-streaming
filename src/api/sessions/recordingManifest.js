'use strict';

// GET /api/sessions/:id/recording — recording manifest (hub#1249)
// Returns { status, durationSec, segmentCount, manifestUrl, mp4Url?, posterUrl?, vttSpriteUrl?, totalBytes? }
// Auth follows session visibility.

const { requireOwner } = require('./auth');

function getRecordingManifest(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (session.visibility !== 'public') {
        const owner = await requireOwner(req, session);
        if (!owner) return res.status(403).json({ error: 'forbidden' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ status: 'pending' });

      // Transcode worker writes recording:<sessionId>
      const rec = await redis.hGetAll(`recording:${session.id}`);
      const channelArn = session.claimedResources && session.claimedResources.channelArn;

      // Also check raw recording list for segment data
      let rawRecords = [];
      if (channelArn && deps.recordingManager) {
        rawRecords = await deps.recordingManager.listRecordings(channelArn).catch(() => []);
      }

      if (!rec || !rec.status) {
        // No transcoded recording yet — check if there are raw HLS recordings
        if (rawRecords.length > 0) {
          const latest = rawRecords[rawRecords.length - 1];
          return res.json({
            status: 'processing',
            durationSec: latest.durationMs ? Math.round(latest.durationMs / 1000) : null,
            segmentCount: latest.segments ? latest.segments.length : null,
            totalBytes: latest.totalSize || null,
          });
        }
        return res.json({ status: 'pending' });
      }

      const base = process.env.INGEST_ENDPOINT || `http://localhost:${process.env.PORT || 3001}`;
      const response = {
        status: rec.status,
        durationSec: null,
        segmentCount: null,
        totalBytes: null,
        manifestUrl: null,
        mp4Url: null,
        posterUrl: null,
        vttSpriteUrl: null,
      };

      if (rec.status === 'available') {
        if (rawRecords.length > 0) {
          const latest = rawRecords[rawRecords.length - 1];
          response.durationSec = latest.durationMs ? Math.round(latest.durationMs / 1000) : null;
          response.segmentCount = latest.segments ? latest.segments.length : null;
          response.totalBytes = latest.totalSize || null;
        }
        response.mp4Url = rec.mp4Key ? `${base}/api/sessions/${session.id}/recording-download-url?format=mp4` : null;
        response.posterUrl = rec.posterKey ? `${base}/api/storage/download?key=${encodeURIComponent(rec.posterKey)}` : null;
        response.vttSpriteUrl = rec.vttKey ? `${base}/api/storage/download?key=${encodeURIComponent(rec.vttKey)}` : null;
        if (channelArn) {
          response.manifestUrl = `${base}/api/channels/${encodeURIComponent(channelArn)}/hls/playlist.m3u8`;
        }
      }

      if (rec.status === 'failed') {
        response.error = rec.error || 'transcode failed';
      }

      res.json(response);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getRecordingManifest };
