const log = require('../../log').child({ subsystem: 'api-transports' });

module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { roomId, participantId } = req.body;
      const { transportManager, roomManager } = dependencies;
    
    // Validate room and participant if provided
    if (roomId) {
      const room = roomManager.getRoom(roomId);
      if (!room) {
        return res.status(404).json({ error: 'Room not found' });
      }
      
      if (participantId) {
        const participant = roomManager.getParticipant(roomId, participantId);
        if (!participant) {
          return res.status(404).json({ error: 'Participant not found in room' });
        }
      }
    }
    
    // Create consumer transport
    const transportData = await transportManager.createConsumerTransport();
    
    // If room and participant are provided, track this transport in the room
    if (roomId && participantId) {
      roomManager.addTransportToParticipant(roomId, participantId, transportData.id, 'consumer');
    }
    
    log.info({ transportId: transportData.id }, 'created consumer transport');
    
    res.json({
      id: transportData.id,
      iceParameters: transportData.iceParameters,
      iceCandidates: transportData.iceCandidates,
      dtlsParameters: transportData.dtlsParameters
    });
  } catch (error) {
    log.error({ err: error.message }, 'error creating consumer transport');
    res.status(500).json({ error: error.message });
  }
  };
};
