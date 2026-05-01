module.exports = (dependencies) => {
  return (req, res) => {
    try {
      const { roomId } = req.params;
      const { roomManager, clusterAdapter } = dependencies;

    // If distributed-core is active, redirect to owning node if not local
    if (clusterAdapter && !clusterAdapter.roomScope.isLocal(roomId)) {
      const entity = clusterAdapter.roomScope.getEntity(roomId);
      if (entity) {
        return res.status(307).json({
          redirect: true,
          nodeId: entity.ownerNodeId,
          roomId,
        });
      }
    }

    const room = roomManager.getRoom(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found' });
    }
    
    const participants = [];
    room.participants.forEach((participant, id) => {
      participants.push({
        id,
        metadata: participant.metadata
      });
    });
    
    res.status(200).json({
      id: room.id,
      participants,
      metadata: room.metadata,
      createdAt: room.createdAt,
      settings: room.settings
    });
  } catch (error) {
    log.error({ err: error.message }, 'error getting room info');
    res.status(500).json({ error: error.message });
  }
  };
};
