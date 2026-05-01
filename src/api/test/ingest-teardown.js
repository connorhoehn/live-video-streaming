// POST /api/test/ingest-teardown
// Body: { producerId, roomId, participantId }
// Closes the PlainTransport producer created by /api/test/ingest and removes it
// from roomManager so the recording tick loop detects zero producers and stops.

const log = require('../../log').child({ subsystem: 'api-test' });

module.exports = ({ roomManager, transportManager }) => async (req, res) => {
  try {
    const { producerId, roomId, participantId } = req.body;
    if (!producerId || !roomId || !participantId) {
      return res.status(400).json({ error: 'Missing producerId, roomId, or participantId' });
    }

    const room = roomManager.getRoom(roomId);
    if (room) {
      const part = room.participants.get(participantId);
      if (part) {
        part.producers.delete(producerId);
        if (part.producers.size === 0 && part.consumers.size === 0) {
          room.participants.delete(participantId);
        }
      }
    }

    // Find and close the ingest transport that owns this producer.
    for (const [id, entry] of transportManager.transports) {
      if (entry.type === 'plain-ingest' && entry.roomId === roomId) {
        const prod = entry.transport.appData && entry.transport.appData.producers && entry.transport.appData.producers.get(producerId);
        if (prod) {
          try { prod.close(); } catch (_) {}
          try { entry.transport.close(); } catch (_) {}
          transportManager.transports.delete(id);
          break;
        }
      }
    }

    res.json({ ok: true });
  } catch (err) {
    log.error({ err: err.message }, 'ingest teardown failed');
    res.status(500).json({ error: err.message });
  }
};
