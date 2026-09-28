const log = require('../../log').child({ subsystem: 'api-stats' });

/**
 * Live transport counts read from TransportManager's registry.
 *
 * `transportManager.transports` holds the WebRTC transports browsers
 * connect over (types 'producer' and 'consumer') AND the server's own
 * transports into it: the recorder's DirectTransports ('direct-recording'),
 * the HLS muxer's and thumbnailer's PlainTransports ('plain-hls',
 * 'plain-thumbnail'), taps ('plain-tap'). Counting the whole map as
 * `webRtcTransports` made an idle SFU with a recording in flight — or a
 * leaked one — look like it still had peers connected, so the server-side
 * ones are reported apart, by type.
 *
 * Also serves GET /api/stats/transport: that route used to read
 * MetricsManager.transportStats, whose addTransport/removeTransport are
 * never called, so it answered 0 while transports were open.
 */
const WEBRTC_TYPES = new Set(['producer', 'consumer']);

function liveTransportStats(transportManager) {
  if (!transportManager) {
    return { webRtcTransports: 0, serverTransports: 0, serverTransportsByType: {}, pipeTransports: 0, producers: 0, consumers: 0 };
  }
  let webRtcTransports = 0;
  let serverTransports = 0;
  const serverTransportsByType = {};
  for (const info of transportManager.transports.values()) {
    const type = (info && info.type) || 'unknown';
    if (WEBRTC_TYPES.has(type)) { webRtcTransports++; continue; }
    serverTransports++;
    serverTransportsByType[type] = (serverTransportsByType[type] || 0) + 1;
  }
  return {
    webRtcTransports,
    serverTransports,
    serverTransportsByType,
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
      // Every transport in the registry costs the worker, WebRTC or not.
      ((transportStats.webRtcTransports + transportStats.serverTransports) * 2) + 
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
