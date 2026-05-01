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
          metadata: { routerId, createdAt: Date.now(), ...metadata }
        });
      } catch (claimError) {
        log.warn({ err: claimError.message }, 'could not claim room in cluster');
      }
    }

    log.info({ roomId: room.id }, 'room created');
    
    res.status(201).json({
      roomId: room.id,
      router: {
        id: routerId,
        rtpCapabilities: router.rtpCapabilities
      }
    });
  } catch (error) {
    log.error({ err: error.message }, 'error creating room');
    res.status(500).json({ error: error.message });
  }
  };
};
