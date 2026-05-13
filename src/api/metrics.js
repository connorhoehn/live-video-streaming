// Prometheus /metrics endpoint. Emits text format from QoeCollector.
const QoeCollector = require('../services/qoeCollector');
const log = require('../log').child({ subsystem: 'api-metrics' });

// Eager-require all metric modules so their Gauge/Counter constructors run and
// register against the served prom registry. Otherwise the dcore_* metrics
// stay invisible until SOMETHING triggers the lazy `require('cluster-metrics')`
// chain inside bearerAuth.js or channelOwnership.js — which under admin-token
// auth NEVER fires, so Grafana sees empty panels (task K1, 2026-05-13).
//
// Side-effect import; no use of the returned value.
require('../observability/cluster-metrics');

module.exports = (dependencies) => async (req, res) => {
  try {
    const collector = dependencies.qoeCollector;
    if (!collector) {
      res.status(503).type('text/plain').send('# qoeCollector not initialized\n');
      return;
    }
    res.set('Content-Type', QoeCollector.PROM_CONTENT_TYPE);
    // formatPrometheus() returns a Promise<string> (it awaits the
    // prom-client Registry.metrics() under the hood). Without await,
    // res.send received a Promise object and Express stringified it
    // to `{}` — Prometheus then saw zero metric samples and Grafana
    // dashboards went blank. Surfaced 2026-05-13 by
    // scripts/validate-metrics-parity.sh.
    res.send(await collector.formatPrometheus());
  } catch (error) {
    log.error({ err: error.message }, '/metrics error');
    res.status(500).type('text/plain').send(`# error: ${error.message}\n`);
  }
};
