const log = require('../../log').child({ subsystem: 'api-pipe' });
/**
 * Cleanup endpoint for cross-node pipe resources.
 *
 * Called by the SOURCE node when a streamer disconnects, so that TARGET nodes
 * can remove the piped participant's producers from their local rooms and
 * close the corresponding pipe producers.
 *
 * Expects body: { originalProducerId, participantId, roomId }
 */
module.exports = (dependencies) => async (req, res) => {
  try {
    const { originalProducerId, participantId, roomId } = req.body;
    const { roomManager, transportManager, nodeId } = dependencies;

    if (!originalProducerId || !participantId || !roomId) {
      return res.status(400).json({
        error: 'Missing required fields: originalProducerId, participantId, roomId'
      });
    }

    log.info(`🧹 [PIPE-CLEANUP] Cleaning up piped producer for participant ${participantId} in room ${roomId} (originalProducerId: ${originalProducerId})`);

    let producerClosed = false;
    let participantRemoved = false;

    // 1. Find and close the pipe producer in the room that was created from this originalProducerId
    const room = roomManager.getRoom(roomId);
    if (room) {
      const participant = room.participants[participantId];
      if (participant && participant.producers) {
        const prodEntries = participant.producers instanceof Map
          ? [...participant.producers.entries()]
          : Object.entries(participant.producers);
        for (const [producerId, producerInfo] of prodEntries) {
          if (producerInfo.originalProducerId === originalProducerId) {
            log.info(`🧹 [PIPE-CLEANUP] Removing piped producer ${producerId} from participant ${participantId}`);
            roomManager.removeProducer(roomId, participantId, producerId);
            producerClosed = true;
          }
        }

        // Re-fetch after mutations to check remaining producers
        const updated = roomManager.getRoom(roomId);
        const updatedPart = updated && updated.participants[participantId];
        const remainingProds = updatedPart
          ? (updatedPart.producers instanceof Map ? updatedPart.producers.size : Object.keys(updatedPart.producers || {}).length)
          : 0;
        if (remainingProds === 0 && participant.metadata && participant.metadata.isPiped) {
          log.info(`🧹 [PIPE-CLEANUP] Removing piped participant ${participantId} from room ${roomId} (no producers left)`);
          await roomManager.leaveRoom(participantId).catch(() => {});
          participantRemoved = true;
        }
      }
    }

    // 2. Close any pipe producers on local pipe transports whose appData
    //    references the originalProducerId.  PipeTransport.produce() stores
    //    the producer on the transport itself; iterate pipe transports.
    for (const [transportId, ptInfo] of transportManager.pipeTransports.entries()) {
      const transport = ptInfo.transport;
      // mediasoup Producer objects are observable -- but we don't keep a
      // separate index of pipe-produced producers, so we skip transport-level
      // close here.  The producer was already created via transport.produce()
      // and lives on that transport.  Closing it directly would require
      // tracking pipe producers in TransportManager (future improvement).
      // The room-level removal above is the important part for discovery.
    }

    log.info(`🧹 [PIPE-CLEANUP] Done on ${nodeId}: producerClosed=${producerClosed}, participantRemoved=${participantRemoved}`);

    res.status(200).json({
      success: true,
      producerClosed,
      participantRemoved
    });
  } catch (error) {
    log.error(`❌ [PIPE-CLEANUP] Failed:`, error);
    res.status(500).json({ error: error.message });
  }
};
