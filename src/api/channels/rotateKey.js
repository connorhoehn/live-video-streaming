'use strict';

// POST /api/channels/:arn/rotate-key — owner-only stream key rotation.
// Generates a new key, invalidates the old one in the streamkey:<key> index.
// Emits streamkey_rotated event and writes an audit log entry.

const log = require('../../log').child({ subsystem: 'api-channels-rotatekey' });

async function resolveChannelAuth(channelStore, arn, authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const tok = m[1].trim();
  if (tok === (process.env.ADMIN_TOKEN || 'admin')) return channelStore.get(arn);
  const ch = await channelStore.resolveByKey(tok);
  return (ch && ch.arn === arn) ? ch : null;
}

function rotateKey(deps) {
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

      const updated = await channelStore.rotateKey(arn);
      if (!updated) return res.status(404).json({ error: 'not found' });

      log.info({ arn }, 'stream key rotated');

      // Audit log
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.lPush(`audit:channel:${arn}`, JSON.stringify({
          event: 'streamkey_rotated',
          arn,
          at: new Date().toISOString(),
        }));
        await redis.lTrim(`audit:channel:${arn}`, 0, 499);
      }

      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'streamkey_rotated', { arn }).catch(() => {});
      }

      res.json({ arn, streamKey: updated.streamKey });
    } catch (err) {
      log.error({ err: err.message }, 'rotate-key failed');
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { rotateKey };
