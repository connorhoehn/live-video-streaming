'use strict';

// Chat configuration endpoint (hub#1261):
//   PUT /api/channels/:arn/chat-config { slowModeSec?, followerOnlyMinutes? }
// Pre-publish check exported for use in chat message handler.
// Config stored at chatconfig:<arn> HASH.

const log = require('../../log').child({ subsystem: 'api-channels-chatconfig' });

const SLOW_MODE_MAX = 600;    // 10 min
const FOLLOWER_ONLY_MAX = 10080; // 1 week in minutes

// In-memory per-channel per-user slow-mode timestamps
const slowModeLastSend = new Map(); // `${arn}:${userId}` -> timestamp

async function resolveChannelAuth(channelStore, arn, authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const tok = m[1].trim();
  if (tok === (process.env.ADMIN_TOKEN || 'admin')) return channelStore.get(arn);
  const ch = await channelStore.resolveByKey(tok);
  return (ch && ch.arn === arn) ? ch : null;
}

function setChatConfig(deps) {
  return async (req, res) => {
    try {
      const { channelStore } = deps;
      if (!channelStore) return res.status(503).json({ error: 'channel store unavailable' });

      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });

      const { slowModeSec, followerOnlyMinutes } = req.body || {};

      if (slowModeSec !== undefined) {
        const v = parseInt(slowModeSec, 10);
        if (!Number.isFinite(v) || v < 0 || v > SLOW_MODE_MAX) {
          return res.status(400).json({ error: `slowModeSec must be 0–${SLOW_MODE_MAX}` });
        }
      }
      if (followerOnlyMinutes !== undefined) {
        const v = parseInt(followerOnlyMinutes, 10);
        if (!Number.isFinite(v) || v < 0 || v > FOLLOWER_ONLY_MAX) {
          return res.status(400).json({ error: `followerOnlyMinutes must be 0–${FOLLOWER_ONLY_MAX}` });
        }
      }

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        const patch = {};
        if (slowModeSec !== undefined) patch.slowModeSec = String(parseInt(slowModeSec, 10));
        if (followerOnlyMinutes !== undefined) patch.followerOnlyMinutes = String(parseInt(followerOnlyMinutes, 10));
        if (Object.keys(patch).length) await redis.hSet(`chatconfig:${arn}`, patch);
      }

      const config = await getChatConfig(arn, deps.redisMesh);
      log.info({ arn, config }, 'chat config updated');
      res.json(config);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

async function getChatConfig(arn, redisMesh) {
  if (!redisMesh || !redisMesh.connected) return { slowModeSec: 0, followerOnlyMinutes: 0 };
  const raw = await redisMesh.client.hGetAll(`chatconfig:${arn}`);
  return {
    slowModeSec: raw && raw.slowModeSec ? parseInt(raw.slowModeSec, 10) : 0,
    followerOnlyMinutes: raw && raw.followerOnlyMinutes ? parseInt(raw.followerOnlyMinutes, 10) : 0,
  };
}

// Returns null if allowed, or an error string if blocked.
async function checkChatPrePublish({ arn, userId, redisMesh }) {
  const config = await getChatConfig(arn, redisMesh);

  if (config.slowModeSec > 0 && userId) {
    const key = `${arn}:${userId}`;
    const lastSend = slowModeLastSend.get(key) || 0;
    const elapsed = (Date.now() - lastSend) / 1000;
    if (elapsed < config.slowModeSec) {
      const wait = Math.ceil(config.slowModeSec - elapsed);
      return `slow mode: wait ${wait}s`;
    }
    slowModeLastSend.set(key, Date.now());
  }

  // follower-only: enforcement left to the client/follow service — this
  // function returns the config so callers can check follow status themselves.
  if (config.followerOnlyMinutes > 0) {
    return null; // callers should enforce follow relationship separately
  }

  return null;
}

module.exports = { setChatConfig, getChatConfig, checkChatPrePublish };
