'use strict';

// Captions endpoints:
//   POST /api/sessions/:id/captions/toggle { enabled }    — owner-only, update captionsEnabled + emit event
//   POST /api/sessions/:id/captions        { text, startSec, endSec, isFinal, speakerLabel? }
//     — rate limit 5 segments/sec/session, emit chat event, persist finals to Redis list

const { requireOwner } = require('./auth');

const SEGMENT_RATE = 5;    // per window
const SEGMENT_WINDOW_MS = 1000;
// In-memory token bucket: sessionId -> { tokens, windowStart }
const segmentBuckets = new Map();

function checkSegmentRate(sessionId) {
  const now = Date.now();
  let b = segmentBuckets.get(sessionId);
  if (!b || now - b.windowStart >= SEGMENT_WINDOW_MS) {
    b = { tokens: SEGMENT_RATE, windowStart: now };
    segmentBuckets.set(sessionId, b);
  }
  if (b.tokens <= 0) return false;
  b.tokens--;
  return true;
}

function toggleCaptions(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const { enabled } = req.body || {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.hSet(`session:${session.id}`, { captionsEnabled: String(enabled) });
      }

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'captions_toggled',
          enabled,
          actorId: session.ownerId,
        }).catch(() => {});
      }

      res.json({ ok: true, captionsEnabled: enabled });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function ingestCaption(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const { text, startSec, endSec, isFinal, speakerLabel } = req.body || {};
      if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
      if (text.length > 500) return res.status(400).json({ error: 'text exceeds 500 chars' });
      if (typeof startSec !== 'number') return res.status(400).json({ error: 'startSec (number) required' });
      if (typeof endSec !== 'number') return res.status(400).json({ error: 'endSec (number) required' });

      if (!checkSegmentRate(session.id)) {
        return res.status(429).json({ error: 'rate limit exceeded (5 segments/sec)' });
      }

      const segment = {
        text,
        startSec,
        endSec,
        isFinal: !!isFinal,
        speakerLabel: speakerLabel || null,
        timestamp: new Date().toISOString(),
      };

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, { type: 'caption', ...segment }).catch(() => {});
      }

      if (isFinal) {
        const redis = deps.redisMesh && deps.redisMesh.client;
        if (redis) {
          await redis.rPush(`captions:${session.id}`, JSON.stringify(segment));
          await redis.lTrim(`captions:${session.id}`, -500, -1);
        }
      }

      res.status(201).json(segment);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { toggleCaptions, ingestCaption };
