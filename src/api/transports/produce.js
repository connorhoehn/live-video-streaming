module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { transportId, kind, rtpParameters, roomId, participantId } = req.body;
      const { transportManager, roomManager, meshPipeManager } = dependencies;

      if (!kind || !rtpParameters) {
        return res.status(400).json({ error: 'Missing kind or rtpParameters' });
      }

      console.log(`📤 [PRODUCE] Creating producer for ${kind} on transport ${transportId}`);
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
            }).catch(err => console.error(`[MESH] Fan-out failed for ${producer.id}:`, err.message));
          }
        } else {
          console.log(`❌ [PRODUCE] Room ${roomId} not found`);
        }
      }

      console.log(`📤 Producer created: ${producer.id}`);
      res.status(200).json({ id: producer.id });
    } catch (error) {
      console.error('Error creating producer:', error);
      res.status(500).json({ error: error.message });
    }
  };
};
