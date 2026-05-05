// Get all producers endpoint
const log = require('../../log').child({ subsystem: 'api-producers' });

function entries(mapOrObj) {
  if (mapOrObj instanceof Map) return mapOrObj.entries();
  if (mapOrObj && typeof mapOrObj === 'object') return Object.entries(mapOrObj);
  return [][Symbol.iterator]();
}

module.exports = (dependencies) => async (req, res) => {
  try {
    const { roomManager, nodeId } = dependencies;

    const allProducers = [];

    const rooms = roomManager.getAllRooms();

    for (const [roomId, room] of Object.entries(rooms)) {
      for (const [participantId, participant] of entries(room.participants)) {
        for (const [producerId, producer] of entries(participant.producers)) {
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

    log.info({ count: allProducers.length, nodeId }, 'found local producers');

    res.status(200).json(allProducers);
  } catch (error) {
    log.error({ err: error.message }, 'error getting producers');
    res.status(500).json({ error: error.message });
  }
};
