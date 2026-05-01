const log = require('../../log').child({ subsystem: 'api-transports' });

module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { transportId, kind, rtpParameters, roomId, participantId } = req.body;
      const { transportManager, roomManager, meshPipeManager } = dependencies;

      if (!kind || !rtpParameters) {
        return res.status(400).json({ error: 'Missing kind or rtpParameters' });
      }

      log.info({ kind, transportId }, 'creating producer');
      const producer = await transportManager.createProducer(transportId, { kind, rtpParameters });

      if (roomId && participantId) {
        const room = roomManager.getRoom(roomId);
        if (room) {
          await roomManager.addProducerToParticipant(roomId, participantId, producer.id, { kind });

          if (meshPipeManager) {
            const live = transportManager.getProducer(producer.id);
            meshPipeManager.fanOutProducer({
              producer: live,
              roomId,
              participantId
            }).catch(err => log.error({ producerId: producer.id, err: err.message }, 'mesh fan-out failed'));
          }
        } else {
          log.warn({ roomId }, 'room not found');
        }
      }

      log.info({ producerId: producer.id }, 'producer created');
      res.status(200).json({ id: producer.id });
    } catch (error) {
      log.error({ err: error.message }, 'error creating producer');
      res.status(500).json({ error: error.message });
    }
  };
};
