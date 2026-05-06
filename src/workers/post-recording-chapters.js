'use strict';

// Post-recording chapter generation worker.
// Called after a session ends and a transcript is available.
// Stores generated chapters in `session:<id>:chapters` (Redis JSON string)
// and patches the session metadata.

const { generateChapters, BACKEND } = require('../services/chapterGen');
const log = require('../log').child({ subsystem: 'post-chapters' });

async function runChapterGeneration({ sessionId, transcript, durationSec, redis }) {
  if (BACKEND === 'none') {
    log.info({ sessionId }, 'chapter gen disabled (CHAPTERS_BACKEND=none)');
    return [];
  }

  log.info({ sessionId, backend: BACKEND }, 'generating chapters');
  const chapters = await generateChapters(transcript, durationSec || 0);
  if (!chapters.length) {
    log.info({ sessionId }, 'no chapters generated');
    return [];
  }

  if (redis) {
    await redis.set(`session:${sessionId}:chapters`, JSON.stringify(chapters)).catch(() => {});
    log.info({ sessionId, count: chapters.length }, 'chapters stored');
  }

  return chapters;
}

// Express handler: GET /api/sessions/:id/chapters
function chaptersHandler(deps) {
  return async (req, res) => {
    try {
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json([]);

      const raw = await redis.get(`session:${req.params.id}:chapters`).catch(() => null);
      if (!raw) return res.json([]);
      try { res.json(JSON.parse(raw)); }
      catch { res.json([]); }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { runChapterGeneration, chaptersHandler };
