// Prometheus /metrics endpoint. Emits text format from QoeCollector.
const QoeCollector = require('../services/qoeCollector');
const log = require('../log').child({ subsystem: 'api-metrics' });

module.exports = (dependencies) => (req, res) => {
  try {
    const collector = dependencies.qoeCollector;
    if (!collector) {
      res.status(503).type('text/plain').send('# qoeCollector not initialized\n');
      return;
    }
    res.set('Content-Type', QoeCollector.PROM_CONTENT_TYPE);
    res.send(collector.formatPrometheus());
  } catch (error) {
    log.error({ err: error.message }, '/metrics error');
    res.status(500).type('text/plain').send(`# error: ${error.message}\n`);
  }
};
