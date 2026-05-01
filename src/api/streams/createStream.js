// Create stream endpoint
const log = require('../../log').child({ subsystem: 'api-streams' });

module.exports = (streams, metricsManager) => async (req, res) => {
  try {
    const { streamName } = req.body;
    const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
    
    const streamId = `stream_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    const stream = {
      id: streamId,
      name: streamName || `Stream ${streams.size + 1}`,
      clientIp,
      createdAt: new Date(),
      producers: new Map(), // audio and video producers
      active: true
    };
    
    streams.set(streamId, stream);
    
    // Track stream creation in mesh
    metricsManager.trackStreamActivity(streamId, 'create', {
      streamName: stream.name,
      clientIp: clientIp
    });

    log.info({ streamId, name: stream.name, clientIp, nodeId: metricsManager.nodeId }, 'stream created');

    res.json({
      streamId: streamId,
      name: stream.name
    });
  } catch (error) {
    log.error({ err: error.message }, 'error creating stream');
    res.status(500).json({ error: error.message });
  }
};
