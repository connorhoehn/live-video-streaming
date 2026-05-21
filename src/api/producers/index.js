// Get all producers endpoint
const log = require('../../log').child({ subsystem: 'api-producers' });

module.exports = (dependencies) => async (req, res) => {
  try {
    const { roomManager, nodeId } = dependencies;
    
    const allProducers = [];
    
    // Get all rooms
    const rooms = roomManager.getAllRooms();
    
    // Iterate through all rooms and participants to collect producers
    for (const [roomId, room] of Object.entries(rooms)) {
      for (const [participantId, participant] of Object.entries(room.participants)) {
        const prods = participant.producers instanceof Map
          ? participant.producers
          : Object.entries(participant.producers || {});
        for (const [producerId, producer] of prods) {
          // Only include local producers (not piped ones)
          if (!producer.isPiped) {
            allProducers.push({
              id: producerId,
              kind: producer.kind,
              participantId: participantId,
              roomId: roomId,
              streamId: `${roomId}_${participantId}`,
              streamName: `${participantId}'s stream`,
              originalProducerId: producerId,
              nodeId: nodeId
            });
          }
        }
      }
    }

    log.debug({ count: allProducers.length, nodeId }, 'found local producers');

    res.status(200).json(allProducers);
  } catch (error) {
    log.error({ err: error.message }, 'error getting producers');
    res.status(500).json({ error: error.message });
  }
};
