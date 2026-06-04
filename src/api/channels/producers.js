const log = require('../../log').child({ subsystem: 'api-channels-producers' });
// GET /api/channels/:arn/producers
// Returns list of active producers in the channel with metadata: kind, participantId, label.
// Enables WHEP viewers to discover all available producers (eg. camera + screen) and open
// targeted WHEP sessions per producer. IVS-like multi-stream consumption pattern.

function findAllProducers(deps, arn) {
  const producers = [];

  // Local producers from room
  const room = deps.roomManager.getRoom(arn);
  if (room) {
    for (const [participantId, part] of room.participants) {
      for (const [producerId, prodMeta] of part.producers) {
        const liveProducer = deps.transportManager.getProducer(producerId);
        if (liveProducer) {
          // v3.1 — dtlsState alongside producer metadata so callers can
          // gate "is this producer actually consumable yet?" without
          // an extra round-trip. Mirrors the snapshot folded into the
          // Stage-WS `subscribed` ack and the readiness signal.
          const tInfo = deps.transportManager.getTransportForProducer
            ? deps.transportManager.getTransportForProducer(producerId)
            : null;
          const dtlsState = tInfo && tInfo.transport ? tInfo.transport.dtlsState : null;
          producers.push({
            id: producerId,
            kind: prodMeta.kind || liveProducer.kind,
            participantId,
            label: liveProducer.appData?.label || null,
            isPiped: false,
            ...(dtlsState ? { dtlsState } : {}),
          });
        }
      }
    }
  }

  // Piped producers from other nodes
  if (deps.meshPipeManager) {
    for (const [id, info] of deps.meshPipeManager.pipedProducers) {
      if (info.roomId === arn) {
        producers.push({
          id,
          kind: info.kind,
          participantId: info.participantId || 'piped',
          label: info.label || null,
          isPiped: true
        });
      }
    }
  }

  return producers;
}

/**
 * v3.1 — channel readiness signal. The hangout join flow uses this to
 * gate the Join button so users don't drop into a half-ready room
 * (publishers present but their DTLS not done → WHEPs hit 425s and
 * tiles flicker). Three readiness states:
 *
 *   empty   — no publishers yet. Joining is a no-op visually.
 *   pending — publishers present but DTLS not yet 'connected'. Join
 *             would race the 425 retry path; better to wait briefly.
 *   ready   — at least one publisher is DTLS-connected. Safe to join.
 *
 * Hangout UI: show "Waiting for publishers…" on `empty`, "Connecting
 * peers…" on `pending`, enable Join on `ready`. Poll every ~500ms
 * with backoff. Long-hung `pending` (>10s) → degrade to "ready
 * anyway" so the user can still join if a peer is permanently stuck.
 */
function buildReadiness(deps, arn) {
  const producers = findAllProducers(deps, arn);
  if (producers.length === 0) {
    return { state: 'empty', totalProducers: 0, readyProducers: 0, participants: [] };
  }
  // Group by participantId and treat a participant as "ready" when ANY
  // of their producers is DTLS-connected. (Both audio + video typically
  // share a transport, but it's robust to handle them independently.)
  const byParticipant = new Map();
  for (const p of producers) {
    if (!byParticipant.has(p.participantId)) {
      byParticipant.set(p.participantId, { ready: false, kinds: new Set() });
    }
    const entry = byParticipant.get(p.participantId);
    entry.kinds.add(p.kind);
    if (p.isPiped) entry.ready = true; // piped means the source pod already had it ready
    else if (p.dtlsState === 'connected') entry.ready = true;
  }
  let readyCount = 0;
  const participants = [];
  for (const [participantId, entry] of byParticipant) {
    if (entry.ready) readyCount += 1;
    participants.push({
      participantId,
      kinds: [...entry.kinds],
      ready: entry.ready,
    });
  }
  return {
    state: readyCount > 0 ? 'ready' : 'pending',
    totalProducers: producers.length,
    readyProducers: readyCount,
    participants,
  };
}

module.exports = (deps) => {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const ch = await deps.channelStore.get(arn);
      if (!ch) {
        return res.status(404).type('application/json').send(JSON.stringify({ error: 'channel not found' }));
      }

      const producers = findAllProducers(deps, arn);

      res.status(200).json({ producers });
    } catch (err) {
      log.error({ err: err.message }, 'producers list failed');
      res.status(500).type('application/json').send(JSON.stringify({ error: err.message }));
    }
  };
};

module.exports.readinessHandler = (deps) => {
  return async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const ch = await deps.channelStore.get(arn);
      if (!ch) {
        return res.status(404).type('application/json').send(JSON.stringify({ error: 'channel not found' }));
      }
      const readiness = buildReadiness(deps, arn);
      res.status(200).json(readiness);
    } catch (err) {
      log.error({ err: err.message }, 'readiness check failed');
      res.status(500).type('application/json').send(JSON.stringify({ error: err.message }));
    }
  };
};

module.exports._buildReadiness = buildReadiness;
module.exports._findAllProducers = findAllProducers;
