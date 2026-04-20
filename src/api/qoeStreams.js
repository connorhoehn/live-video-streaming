// Human-readable QoE stream snapshot as JSON.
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
    console.error('❌ /api/streams (qoe) error:', error);
    res.status(500).json({ error: error.message });
  }
};
