'use strict';

// Shared defensive prom-client loader for all metrics modules.
//
// Why this exists: during a rolling deploy or test runs that don't install
// optional native dependencies, prom-client may not be present in node_modules.
// Each metrics module (metrics.js, metrics-prom.js, cluster-metrics.js) needs
// the same fallback stubs so the SFU boots and the worst case is silent no-op
// metrics — never a crash loop.
//
// Usage:
//   const promClient = require('../observability/_promClientStub');
//
// The returned object is either the real prom-client module or a drop-in stub
// with the union of all methods required across our three metrics modules. The
// stub surface is a superset so any consumer can use any method.

const log = require('../log').child({ subsystem: 'metrics' });

let promClient;
try { promClient = require('prom-client'); } catch (_) { /* see below */ }

if (!promClient || !promClient.Registry) {
  const noop = () => {};
  // Shared stub metric handle: the same object is returned by .labels() so
  // callers that chain .labels({}).inc() or .labels({}).set() never throw.
  const stub = {
    inc: noop, dec: noop, set: noop, observe: noop,
    labels() { return stub; },
    reset: noop,
    get() { return { values: [] }; },
  };

  class StubRegistry {
    constructor() { this.contentType = 'text/plain'; }
    registerMetric() {}
    removeSingleMetric() {}
    getSingleMetric() { return null; }
    getMetricsAsJSON() { return []; }
    metrics() { return ''; }
    resetMetrics() {}
    setDefaultLabels() {}
    clear() {}
  }

  promClient = {
    Registry:  StubRegistry,
    Gauge:     class { constructor() {} inc(){} dec(){} set(){} reset(){} labels(){ return stub; } get(){ return { values: [] }; } },
    Counter:   class { constructor() {} inc(){} reset(){}        labels(){ return stub; } get(){ return { values: [] }; } },
    Histogram: class { constructor() {} observe(){} reset(){}    labels(){ return stub; } get(){ return { values: [] }; } },
    collectDefaultMetrics() {},
  };

  log.warn('prom-client not installed, metrics disabled - rebuild image to enable');
}

module.exports = promClient;
