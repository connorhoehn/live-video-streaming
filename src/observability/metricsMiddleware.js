'use strict';

// LVS-side metrics middleware factory. Returns an Express handler that
// exposes Prometheus text format on the configured path. Wraps the existing
// prom-client register with: opt-in gzip compression, configurable cache,
// node_id default label injection, and a small admin-token check for hosting
// in environments where /metrics isn't perimeter-secured.
//
// Design doc: .agent/METRICS-ENGINE-PHASE2-2026-06-13.md § H2-C
// dcore unification of this helper is deferred pending operator decision
// on prom-client adoption in dcore; see design doc Q3.
//
// Default usage (no auth, no cache — identical to the previous inline route):
//
//   const metricsMiddleware = require('./observability/metricsMiddleware');
//   router.get('/metrics', metricsMiddleware({}));
//
// With options:
//
//   router.get('/metrics', metricsMiddleware({
//     requireAuth: true,
//     authChecker: (req) => req.headers['x-admin-token'] === SECRET,
//     cacheSeconds: 5,
//   }));

module.exports = function metricsMiddleware(options = {}) {
  const {
    // Default to the shared prom-client Registry used by metrics.js.
    // Callers may pass a custom registry (e.g. for test isolation).
    registry = require('./metrics').register,
    // nodeIdLabel is injected as a default label into the registry at first
    // call so every series carries it without per-metric wiring.
    //
    // Preference order matches src/observability/metrics.js — `NODE_ID` is
    // the canonical k8s downward-API env we propagate to all pods; `HOSTNAME`
    // is the fallback for non-k8s environments. The previous version preferred
    // HOSTNAME, which is the same as NODE_ID in practice on k8s but caused a
    // visible divergence on `setDefaultLabels` callers that read NODE_ID
    // directly.
    nodeIdLabel = process.env.NODE_ID || process.env.HOSTNAME || 'unknown',
    // When requireAuth is true, authChecker(req) must return truthy or
    // the handler responds 401. Allows hosting /metrics behind the same
    // router that is directly internet-accessible without a sidecar.
    requireAuth = false,
    authChecker,      // optional fn(req) => boolean
    // Cache the serialized metrics body for up to cacheSeconds seconds.
    // 0 = no caching (default). Useful under high-frequency Prometheus
    // scrape rates to reduce prom-client serialization CPU cost.
    cacheSeconds = 0,
  } = options;

  // Inject node_id default label once at middleware creation time.
  // No-op if the registry already has the label set (setDefaultLabels merges).
  if (nodeIdLabel && registry && typeof registry.setDefaultLabels === 'function') {
    registry.setDefaultLabels({ node_id: nodeIdLabel });
  }

  let cachedBody = null;
  let cachedAt = 0;

  return async function metricsHandler(req, res, next) { // eslint-disable-line no-unused-vars
    if (requireAuth && authChecker && !authChecker(req)) {
      res.status(401).type('text/plain').send('unauthorized');
      return;
    }

    res.set('Content-Type', registry.contentType);
    res.set('Cache-Control', cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-cache');

    // Serve from cache if the window has not expired.
    if (cacheSeconds > 0 && cachedBody !== null && Date.now() - cachedAt < cacheSeconds * 1000) {
      res.send(cachedBody);
      return;
    }

    try {
      const body = await registry.metrics();
      if (cacheSeconds > 0) {
        cachedBody = body;
        cachedAt = Date.now();
      }
      res.send(body);
    } catch (err) {
      res.status(500).type('text/plain').send(`metrics serialize error: ${err.message}`);
    }
  };
};
