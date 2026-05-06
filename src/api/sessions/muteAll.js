'use strict';

// POST /api/sessions/:id/mute-all — owner-only
// Pauses all audio producers in the session's stage room.
// Emits force_muted chat event. Per-participant unmute requires their own action.

const { requireOwner, resolveOwnerId } = require('./auth');

function muteAll(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const actorId = (await resolveOwnerId(req)) || session.ownerId;

      // Pause audio producers in the stage room if mediasoup is available
      const pausedCount = await pauseAudioProducers(deps, session);

      if (deps.chatHub) {
        deps.chatHub.sendSystemMessage(session.id, {
          type: 'force_muted',
          actorId,
          scope: 'all',
        }).catch(() => {});
      }

      res.json({ ok: true, pausedCount, actorId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

async function pauseAudioProducers(deps, session) {
  const { roomManager, transportManager } = deps;
  if (!roomManager || !transportManager) return 0;

  // Stage room id comes from claimedResources.stageId or channelArn
  const roomId = (session.claimedResources && (session.claimedResources.stageId || session.claimedResources.channelArn)) || session.id;
  const room = roomManager.getRoom(roomId);
  if (!room) return 0;

  let count = 0;
  const participants = room.participants || {};
  for (const participant of Object.values(participants)) {
    const producers = participant.producers instanceof Map
      ? [...participant.producers.entries()]
      : Object.entries(participant.producers || {});

    for (const [producerId, producerMeta] of producers) {
      if (producerMeta && producerMeta.kind !== 'audio') continue;
      const producer = transportManager.getProducer(producerId);
      if (producer && !producer.paused) {
        try { await producer.pause(); count++; } catch (_) {}
      }
    }
  }
  return count;
}

module.exports = { muteAll };
