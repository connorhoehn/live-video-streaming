'use strict';

// POST /api/sessions/:id/start
// Returns ingest credentials (WHIP URL + stream key) for the session's channel.
// Body { goLive: true } transitions CREATING -> LIVE.
// Idempotent: repeat calls with the same session in LIVE state rotate the key.

const { requireOwner } = require('./auth');

function startSession(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, channelStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      if (!['CREATING', 'LIVE'].includes(session.status)) {
        return res.status(409).json({ error: `session is ${session.status}, expected CREATING or LIVE` });
      }

      // Ensure we have a channel to stream to
      let channelArn = session.claimedResources && session.claimedResources.channelArn;
      if (!channelArn && channelStore) {
        // Lazy claim: create a channel on-demand if pool didn't supply one
        const ch = await channelStore.create({ name: `session-${session.id}` });
        channelArn = ch.arn;
        const resources = { ...session.claimedResources, channelArn };
        await sessionStore.setClaimedResources(session.id, resources);
      }

      if (!channelArn) {
        return res.status(503).json({ error: 'no channel available for this session' });
      }

      // Rotate stream key so each call to /start issues a fresh credential
      const streamKey = await sessionStore.rotateStreamKey(session.id);

      // Optionally transition to LIVE when goLive flag is set
      if (req.body && req.body.goLive === true && session.status === 'CREATING') {
        await sessionStore.setStatus(session.id, 'LIVE');
        // Category live index
        if (session.category) {
          const redis = deps.redisMesh && deps.redisMesh.client;
          if (redis) redis.sAdd(`category:${session.category}:live`, session.id).catch(() => {});
        }
      }

      const ingestBase = process.env.INGEST_ENDPOINT || `http://localhost:${process.env.PORT || 3001}`;
      const encodedArn = encodeURIComponent(channelArn);

      res.json({
        ingestEndpoint: `${ingestBase}/api/channels/${encodedArn}/whip`,
        streamKey,
        whipUrl: `${ingestBase}/api/channels/${encodedArn}/whip`,
        whipToken: streamKey,
        channelArn,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { startSession };
