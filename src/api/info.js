module.exports = (dependencies) => (req, res) => {
  const metrics = dependencies.metricsManager.getMetrics();
  const streams = dependencies.streamManager || dependencies.roomManager || new Map();
  res.json({
    nodeId: dependencies.metricsManager.nodeId,
    port: dependencies.metricsManager.port,
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    streams: streams.size || 0,
    rooms: dependencies.roomManager?.size || 0,
    transports: metrics.transportStats?.total || 0,
    producers: metrics.transportStats?.producers || 0,
    consumers: metrics.transportStats?.consumers || 0,
    timestamp: new Date().toISOString()
  });
};
