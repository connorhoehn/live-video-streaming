const log = require('../../log').child({ subsystem: 'api-stats' });

/**
 * Live transport counts read from TransportManager's registry.
 *
 * `transportManager.transports` holds the WebRTC transports browsers
 * connect over AND the recorder's server-side DirectTransports
 * (RecordingManager registers each leg's as `type: 'direct-recording'`).
 * Counting the whole map as `webRtcTransports` made an idle SFU with a
 * recording in flight — or a leaked one — look like it still had peers
 * connected, so recording transports are reported on their own line.
 *
 * Also serves GET /api/stats/transport: that route used to read
 * MetricsManager.transportStats, whose addTransport/removeTransport are
 * never called, so it answered 0 while transports were open.
 */
function liveTransportStats(transportManager) {
  if (!transportManager) {
    return { webRtcTransports: 0, recordingTransports: 0, pipeTransports: 0, producers: 0, consumers: 0 };
  }
  let webRtcTransports = 0;
  let recordingTransports = 0;
  for (const info of transportManager.transports.values()) {
    if (info && info.type === 'direct-recording') recordingTransports++;
    else webRtcTransports++;
  }
  return {
    webRtcTransports,
    recordingTransports,
    pipeTransports: transportManager.pipeTransports.size,
    producers: transportManager.getProducerCount(),
    consumers: transportManager.getConsumerCount(),
  };
}

module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { roomManager, transportManager, routerManager } = dependencies;
      const { NODE_ID } = require('../../utils/constants');
    
    // Get room statistics
    const roomStats = roomManager ? {
      rooms: roomManager.rooms.size,
      participants: Array.from(roomManager.rooms.values()).reduce(
        (sum, room) => sum + room.participants.size, 0
      ),
      producers: Array.from(roomManager.rooms.values()).reduce(
        (sum, room) => sum + Array.from(room.producers.values())
          .reduce((s, set) => s + set.size, 0), 0
      ),
      consumers: Array.from(roomManager.rooms.values()).reduce(
        (sum, room) => sum + Array.from(room.consumers.values())
          .reduce((s, set) => s + set.size, 0), 0
      )
    } : { rooms: 0, participants: 0, producers: 0, consumers: 0 };

    // Get transport statistics (live registry — see liveTransportStats)
    const transportStats = liveTransportStats(transportManager);
    
    // Get router statistics
    const routerStats = routerManager ? {
      routers: routerManager.routers.size,
      workerLoad: Array.from(routerManager.workerLoadMap.values())
    } : { 
      routers: 1,
      workerLoad: [0]
    };
    
    // Calculate load
    const currentLoad = Math.min(100, 
      (transportStats.webRtcTransports * 2) + 
      (transportStats.producers * 5) +
      (transportStats.consumers * 1) +
      (roomStats.participants * 2)
    );
    
    res.json({
      nodeId: NODE_ID,
      uptime: process.uptime(),
      rooms: roomStats,
      transports: transportStats,
      routers: routerStats,
      load: currentLoad,
      lastUpdated: new Date()
    });
  } catch (error) {
    log.error({ err: error.message }, 'error getting stats');
    res.status(500).json({ error: error.message });
  }
  };
};

module.exports.liveTransportStats = liveTransportStats;
