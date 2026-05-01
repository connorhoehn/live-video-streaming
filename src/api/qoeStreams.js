// Human-readable QoE stream snapshot as JSON.
const log = require('../log').child({ subsystem: 'api-qoe' });

module.exports = (dependencies) => (req, res) => {
  try {
    const collector = dependencies.qoeCollector;
    if (!collector) {
      res.status(503).json({ error: 'qoeCollector not initialized' });
      return;
    }
    res.json({
      node: collector.getNodeStats(),
      streams: collector.getStreamStats(),
      pipedStreams: collector.getPipeStats()
    });
  } catch (error) {
    log.error({ err: error.message }, '/api/streams (qoe) error');
    res.status(500).json({ error: error.message });
  }
};
