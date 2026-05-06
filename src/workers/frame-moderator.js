'use strict';

// Frame moderation worker. Samples one frame per FRAME_MOD_INTERVAL_SEC (default 30s)
// from active sessions with moderationEnabled=true.
//
// Backend env: FRAME_MOD_BACKEND=none|rekognition|bedrock|local-yolov8
// Default: none (disabled).
//
// Strike model:
//   Key: `modstrikes:frame:<sessionId>:<userId>` incr, 1h TTL
//   3 strikes → auto-disconnect participant (via chatHub.disconnectUser)
//
// Events persisted to `moderation:<sessionId>:events` (LIST).

const BACKEND = process.env.FRAME_MOD_BACKEND || 'none';
const INTERVAL_SEC = parseInt(process.env.FRAME_MOD_INTERVAL_SEC, 10) || 30;
const STRIKE_THRESHOLD = 3;
const log = require('../log').child({ subsystem: 'frame-moderator' });

// --- Backend stubs -----------------------------------------------------------

async function analyzeFrameNone() { return { flagged: false, labels: [] }; }

async function analyzeFrameRekognition(imageBytes) {
  const { RekognitionClient, DetectModerationLabelsCommand } = await import('@aws-sdk/client-rekognition').catch(() => ({}));
  if (!RekognitionClient) return { flagged: false, labels: [], error: 'aws sdk not installed' };
  const client = new RekognitionClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const result = await client.send(new DetectModerationLabelsCommand({
    Image: { Bytes: imageBytes },
    MinConfidence: 70,
  }));
  const labels = (result.ModerationLabels || []).map(l => l.Name);
  return { flagged: labels.length > 0, labels };
}

async function analyzeFrame(imageBytes) {
  switch (BACKEND) {
    case 'rekognition': return analyzeFrameRekognition(imageBytes);
    case 'bedrock':
    case 'local-yolov8':
      return { flagged: false, labels: [], error: `${BACKEND} not yet integrated` };
    default: return analyzeFrameNone();
  }
}

// --- Worker ------------------------------------------------------------------

class FrameModerator {
  constructor({ sessionStore, redisMesh, chatHub, snapshotFn }) {
    this.sessionStore = sessionStore;
    this.redisMesh = redisMesh;
    this.chatHub = chatHub;
    // snapshotFn(sessionId) → Promise<Buffer|null> — provided by SFU layer
    this.snapshotFn = snapshotFn || (() => Promise.resolve(null));
    this._timer = null;
  }

  start() {
    if (BACKEND === 'none') return;
    log.info({ backend: BACKEND, intervalSec: INTERVAL_SEC }, 'frame-moderator starting');
    this._timer = setInterval(() => this._tick().catch(e => log.warn({ err: e.message }, 'tick failed')), INTERVAL_SEC * 1000);
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  async _tick() {
    if (!this.sessionStore) return;
    const sessions = await this.sessionStore.listByStatus('LIVE').catch(() => []);
    const moderated = sessions.filter(s => s.moderationEnabled);
    for (const session of moderated) {
      this._checkSession(session).catch(() => {});
    }
  }

  async _checkSession(session) {
    const imageBytes = await this.snapshotFn(session.id).catch(() => null);
    if (!imageBytes) return;

    const result = await analyzeFrame(imageBytes);
    const redis = this.redisMesh && this.redisMesh.client;

    // Persist event
    const event = {
      sessionId: session.id,
      flagged: result.flagged,
      labels: result.labels,
      ts: Date.now(),
    };
    if (redis) {
      await redis.rPush(`moderation:${session.id}:events`, JSON.stringify(event)).catch(() => {});
      await redis.lTrim(`moderation:${session.id}:events`, -500, -1).catch(() => {});
    }

    if (!result.flagged) return;

    log.warn({ sessionId: session.id, labels: result.labels }, 'frame flagged');

    // Increment strike for session owner (frame-level: no per-user detection here)
    const userId = session.ownerId;
    if (redis && userId) {
      const strikeKey = `modstrikes:frame:${session.id}:${userId}`;
      const strikes = await redis.incr(strikeKey).catch(() => 1);
      await redis.expire(strikeKey, 3600).catch(() => {});

      if (strikes >= STRIKE_THRESHOLD && this.chatHub) {
        log.warn({ sessionId: session.id, userId }, 'auto-disconnect due to frame strikes');
        this.chatHub.disconnectUser({ arn: session.id, userId, reason: 'moderation_frame_violation' }).catch(() => {});
      }
    }
  }
}

module.exports = { FrameModerator, BACKEND };
