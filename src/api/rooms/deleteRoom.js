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
          console.warn(`[deleteRoom] Could not release room in cluster: ${releaseError.message}`);
        }
      }

      console.log(`Room deleted: ${roomId}`);

      res.status(200).json({ message: 'Room closed successfully' });
    } catch (error) {
      console.error('Error closing room:', error);
      res.status(500).json({ error: error.message });
    }
  };
};
