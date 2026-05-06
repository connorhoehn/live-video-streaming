'use strict';

// POST /api/sessions/:id/go-live (owner-only)
// Transitions a SCHEDULED session to CREATING, claims pool resources, returns ingest creds.

const { requireOwner } = require('./auth');

function goLive(deps) {
  return async (req, res) => {
    try {
      const { sessionStore, channelStore, poolService, webhookDispatcher } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      if (session.status !== 'SCHEDULED') {
        return res.status(409).json({ error: `session is ${session.status}, expected SCHEDULED` });
      }

      if (session.scheduledFor) {
        const t = new Date(session.scheduledFor);
        if (!isNaN(t.getTime()) && t > new Date()) {
          return res.status(409).json({ error: `scheduledFor has not arrived yet (${session.scheduledFor})` });
        }
      }

      // Lazy-claim pool resources
      const resources = { ...(session.claimedResources || {}) };
      try {
        if (!resources.channelArn) {
          if (poolService) {
            resources.channelArn = await poolService.claim('CHANNEL', session.id);
          } else if (channelStore) {
            const ch = await channelStore.create({ name: `session-${session.id}` });
            resources.channelArn = ch.arn;
          }
        }
        if (!resources.chatRoomArn && poolService) {
          resources.chatRoomArn = await poolService.claim('ROOM', session.id);
        }
        if (!resources.stageId && session.sessionType === 'HANGOUT' && poolService) {
          resources.stageId = await poolService.claim('STAGE', session.id);
        }
        await sessionStore.setClaimedResources(session.id, resources);
      } catch (_) {
        // Pool failure is non-fatal; proceed with whatever was claimed
      }

      // Transition SCHEDULED -> CREATING
      await sessionStore.setStatus(session.id, 'CREATING');

      // Issue fresh stream key
      const streamKey = await sessionStore.rotateStreamKey(session.id);

      const ingestBase = process.env.INGEST_ENDPOINT || `http://localhost:${process.env.PORT || 3001}`;
      const channelArn = resources.channelArn;
      const encodedArn = channelArn ? encodeURIComponent(channelArn) : null;

      // Emit session.went_live
      if (webhookDispatcher && channelArn) {
        webhookDispatcher.emit(channelArn, 'session.went_live', { sessionId: session.id }).catch(() => {});
      }

      // Notify followers: creator.went_live
      if (deps.followService && session.ownerId) {
        deps.followService.getFollowers(session.ownerId).then(followerIds => {
          if (!followerIds.length) return;
          const redis = deps.redisMesh && deps.redisMesh.client;
          if (!redis) return;
          const notif = JSON.stringify({ type: 'creator.went_live', creatorId: session.ownerId, sessionId: session.id, occurredAt: new Date().toISOString() });
          for (const fId of followerIds) {
            redis.lPush(`notifications:${fId}`, notif).catch(() => {});
            redis.lTrim(`notifications:${fId}`, 0, 199).catch(() => {});
          }
        }).catch(() => {});
      }

      res.json({
        status: 'CREATING',
        ingestEndpoint: encodedArn ? `${ingestBase}/api/channels/${encodedArn}/whip` : null,
        streamKey,
        whipUrl: encodedArn ? `${ingestBase}/api/channels/${encodedArn}/whip` : null,
        whipToken: streamKey,
        channelArn: channelArn || null,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { goLive };
