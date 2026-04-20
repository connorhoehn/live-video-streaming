module.exports = ({ meshPipeManager, roomManager, nodeId }) => async (req, res) => {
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

    res.json(result);
  } catch (err) {
    console.error('[MESH] remote produce failed:', err);
    res.status(500).json({ error: err.message });
  }
};
