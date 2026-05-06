'use strict';

// GET /api/sessions/:id/transcript — fetch finalized transcript JSON + plaintext
// Transcript is populated by post-recording-transcribe worker into Redis:
//   transcript:<sessionId>   HASH { status, segments (JSON), fullText, updatedAt }

const { requireOwner } = require('./auth');

function getTranscript(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      // Auth: owner or public session
      if (session.visibility !== 'public') {
        const owner = await requireOwner(req, session);
        if (!owner) return res.status(403).json({ error: 'forbidden' });
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) {
        return res.json({ status: 'pending' });
      }

      const raw = await redis.hGetAll(`transcript:${session.id}`);
      if (!raw || !raw.status) {
        return res.json({ status: 'pending' });
      }

      const response = { status: raw.status, updatedAt: raw.updatedAt || null };

      if (raw.status === 'available') {
        try { response.segments = JSON.parse(raw.segments || '[]'); } catch (_) { response.segments = []; }
        response.fullText = raw.fullText || '';
      }

      if (raw.status === 'failed') {
        response.error = raw.error || 'transcription failed';
      }

      res.json(response);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getTranscript };
