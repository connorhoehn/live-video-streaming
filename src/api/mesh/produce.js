const log = require('../../log').child({ subsystem: 'api-mesh' });

module.exports = ({ meshPipeManager, roomManager, streamEventsHub, transportManager, nodeId }) => async (req, res) => {
  try {
    const {
      sourceNodeId, originalProducerId, id, kind, rtpParameters, paused,
      roomId, participantId
    } = req.body;
    if (!sourceNodeId || !id || !kind || !rtpParameters) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const result = await meshPipeManager.handleRemoteProduce({
      sourceNodeId, originalProducerId, id, kind, rtpParameters, paused,
      roomId, participantId
    });

    if (roomId && participantId && roomManager) {
      let room = roomManager.getRoom(roomId);
      if (!room) room = await roomManager.createRoom({ roomId });
      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, {
          id: participantId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
          metadata: { username: participantId, isPiped: true, originalNode: sourceNodeId }
        });
      }
      const participant = room.participants.get(participantId);
      participant.producers.set(result.id, {
        id: result.id,
        kind,
        originalProducerId,
        isPiped: true,
        sourceNode: sourceNodeId
      });
    }

    if (streamEventsHub && roomId) {
      streamEventsHub.emit(roomId, 'producer.added', {
        producerId: result.id, kind, participantId,
        isPiped: true, sourceNode: sourceNodeId, originalProducerId
      });
      const live = transportManager && transportManager.getProducer && transportManager.getProducer(result.id);
      if (live && live.observer) {
        live.observer.once('close', () => {
          streamEventsHub.emit(roomId, 'producer.removed', {
            producerId: result.id, kind, participantId, isPiped: true, sourceNode: sourceNodeId
          });
        });
      }
    }

    res.json(result);
  } catch (err) {
    log.error({ err: err.message }, 'remote produce failed');
    res.status(500).json({ error: err.message });
  }
};
