/**
 * Pipe-produce endpoint for cross-node fan-out.
 *
 * Called by the SOURCE node after it does pipeTransport.consume({ producerId }).
 * The source sends the resulting kind + rtpParameters here so the TARGET node
 * can call pipeTransport.produce() to materialize a local Producer from inbound RTP.
 */
module.exports = (dependencies) => async (req, res) => {
  try {
    const { transportId } = req.params;
    const { kind, rtpParameters, originalProducerId, roomId, participantId } = req.body;

    const { transportManager, roomManager, nodeId } = dependencies;

    if (!kind || !rtpParameters) {
      return res.status(400).json({ error: 'Missing kind or rtpParameters' });
    }

    // Look up the pipe transport on this (target) node
    const pipeTransportInfo = transportManager.getPipeTransport(transportId);
    if (!pipeTransportInfo) {
      return res.status(404).json({ error: `Pipe transport ${transportId} not found` });
    }

    console.log(`🔄 [PIPE-PRODUCE] Creating local producer from inbound RTP on transport ${transportId}`);
    console.log(`🔄 [PIPE-PRODUCE] kind=${kind}, originalProducerId=${originalProducerId}`);

    // produce() on a PipeTransport creates a local Producer from the incoming RTP stream
    const producer = await pipeTransportInfo.transport.produce({
      kind,
      rtpParameters,
      appData: {
        originalProducerId,
        pipeOrigin: true,
        sourceNode: req.body.sourceNode || 'unknown'
      }
    });

    console.log(`✅ [PIPE-PRODUCE] Created local producer ${producer.id} (${kind}) from piped stream`);

    // Register the piped producer in the room so local viewers can discover and consume it
    if (roomId && participantId && roomManager) {
      let room = roomManager.getRoom(roomId);
      if (!room) {
        room = roomManager.createRoom(roomId);
        console.log(`🏠 [PIPE-PRODUCE] Created room ${roomId}`);
      }

      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, {
          id: participantId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
          metadata: {
            username: participantId,
            isPiped: true,
            sourceNode: req.body.sourceNode || 'unknown'
          }
        });
        console.log(`👤 [PIPE-PRODUCE] Added piped participant ${participantId} to room ${roomId}`);
      }

      const participant = room.participants.get(participantId);
      participant.producers.set(producer.id, {
        id: producer.id,
        kind: producer.kind,
        originalProducerId,
        isPiped: true,
        sourceNode: req.body.sourceNode || 'unknown'
      });

      console.log(`📤 [PIPE-PRODUCE] Registered piped producer ${producer.id} in room ${roomId}`);
    }

    res.status(200).json({
      id: producer.id,
      kind: producer.kind,
      originalProducerId
    });
  } catch (error) {
    console.error(`❌ [PIPE-PRODUCE] Failed:`, error);
    res.status(500).json({ error: error.message });
  }
};
