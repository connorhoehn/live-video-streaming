module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { metadata, settings } = req.body;
      const { roomManager, router, clusterAdapter } = dependencies;

      const room = await roomManager.createRoom({
        metadata,
        settings,
        ...req.body
      });

      // Assign router to room
      const routerId = router.id;
      await roomManager.setRoomRouter(room.id, routerId);

      // Register room ownership in distributed-core if available
      if (clusterAdapter) {
        try {
          await clusterAdapter.roomScope.claim(room.id, {
            metadata: {
              routerId,
              createdAt: Date.now(),
              maxParticipants: settings?.maxParticipants,
              ...metadata,
            },
          });
        } catch (claimError) {
          console.warn(`[createRoom] Could not claim room in cluster: ${claimError.message}`);
        }
      }

      console.log(`Room created: ${room.id}`);

      res.status(201).json({
        roomId: room.id,
        router: {
          id: routerId,
          rtpCapabilities: router.rtpCapabilities
        }
      });
    } catch (error) {
      console.error('Error creating room:', error);
      res.status(500).json({ error: error.message });
    }
  };
};
