module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { roomId, participantId, metadata } = req.body;
      const { roomManager, routerManager, router, clusterAdapter } = dependencies;

      if (!roomId) {
        return res.status(400).json({ error: 'roomId is required' });
      }

      if (!participantId) {
        return res.status(400).json({ error: 'participantId is required' });
      }

      // If distributed-core is available, check if this node owns the room
      if (clusterAdapter) {
        const isLocal = clusterAdapter.roomScope.isLocal(roomId);
        if (!isLocal) {
          // Check if the room exists elsewhere in the cluster
          const target = await clusterAdapter.roomScope.route(roomId);
          if (target && !target.isLocal) {
            // Redirect client to the owning node
            return res.status(307).json({
              redirect: true,
              nodeId: target.nodeId,
              host: target.address || process.env.POD_IP || 'localhost',
              port: target.port,
              roomId,
            });
          }
          // Room not found in cluster — fall through to local lookup
        }
      }

      const room = roomManager.getRoom(roomId);
      if (!room) {
        return res.status(404).json({ error: 'Room not found' });
      }

      await roomManager.joinRoom(roomId, participantId, { metadata });

      const routerId = roomManager.getRoomRouterId(roomId);
      const currentRouter = routerManager.getRouter(routerId) || router;

      if (!currentRouter) {
        return res.status(500).json({ error: 'Router not found for room' });
      }

      console.log(`Participant ${participantId} joined room ${roomId}`);

      res.status(200).json({
        roomId,
        routerId,
        rtpCapabilities: currentRouter.rtpCapabilities
      });
    } catch (error) {
      console.error('Error joining room:', error);
      res.status(500).json({ error: error.message });
    }
  };
};
