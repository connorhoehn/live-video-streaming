module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { roomId } = req.params;
      const { roomManager, clusterAdapter } = dependencies;

    const room = roomManager.getRoom(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found' });
    }

    await roomManager.closeRoom(roomId);

    // Release room ownership in distributed-core if available
    if (clusterAdapter) {
      try {
        await clusterAdapter.roomScope.release(roomId);
      } catch (releaseError) {
        log.warn({ err: releaseError.message }, 'could not release room in cluster');
      }
    }

    log.info({ roomId }, 'room deleted');
    
    res.status(200).json({ message: 'Room closed successfully' });
  } catch (error) {
    log.error({ err: error.message }, 'error closing room');
    res.status(500).json({ error: error.message });
  }
  };
};
