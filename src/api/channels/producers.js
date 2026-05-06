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
          producers.push({
            id: producerId,
            kind: prodMeta.kind || liveProducer.kind,
            participantId,
            label: liveProducer.appData?.label || null,
            isPiped: false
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
