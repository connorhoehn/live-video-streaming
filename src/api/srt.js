// GET /api/srt/status — SRT ingest health check and active sessions
const log = require('../log').child({ subsystem: 'api-srt' });

function makeSrtRouter(deps) {
  const express = require('express');
  const r = express.Router();

  // GET /api/srt/status — health check and active sessions list
  r.get('/status', (req, res) => {
    try {
      if (!deps.srtIngestServer) {
        return res.status(503).json({
          error: 'SRT ingest not available',
          enabled: false
        });
      }

      const sessions = deps.srtIngestServer.getSessions();
      const listener = deps.srtIngestServer.listener;

      res.json({
        enabled: true,
        port: listener ? listener.port : null,
        mode: listener ? listener.mode : 'stopped',
        activeSessions: sessions.length,
        sessions: sessions.map(s => ({
          arn: s.arn,
          participantId: s.participantId,
          startedAt: s.startedAt
          // omit streamKey for security
        }))
      });
    } catch (err) {
      log.error({ err: err.message }, 'SRT status failed');
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/srt/start — manually trigger SRT session for a streamKey (testing)
  r.post('/start', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      if (!deps.srtIngestServer) {
        return res.status(503).json({ error: 'SRT ingest not available' });
      }

      const { streamKey } = req.body || {};
      if (!streamKey) {
        return res.status(400).json({ error: 'streamKey required' });
      }

      await deps.srtIngestServer.startStream(streamKey);
      res.json({ ok: true, streamKey });
    } catch (err) {
      log.error({ err: err.message }, 'SRT start failed');
      res.status(500).json({ error: err.message });
    }
  });

  return r;
}

module.exports = makeSrtRouter;
