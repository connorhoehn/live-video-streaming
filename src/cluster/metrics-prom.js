const log = require('../log').child({ subsystem: 'metrics-prom' });
// Bridge from distributed-core's `MetricsRegistry` interface to our existing
// `prom-client` setup.
//
// Phase 0 of the distributed-core migration (see
// docs/proposals/distributed-core-integration/04-migration-phases.md §4.1)
// calls for a thin adapter so kernel primitives (FailureDetector,
// ResourceRouter, ClusterLeaderElection, ...) can record metrics through a
// common interface. We hit `getSnapshot()` directly and translate to
// prom-client's API rather than wrapping the upstream `formatPrometheus`
// formatter — that keeps everything on the SFU's existing `/metrics`
// endpoint with our existing labels and naming.
//
// Interface (mirrors distributed-core/src/monitoring/MetricsRegistry.ts):
//   counter(name, opts?)   -> { inc(v=1, labels?), reset(), labels(map): handle, get(): number }
//   gauge(name, opts?)     -> { set(v, labels?), inc(v=1, labels?), dec(v=1, labels?),
//                                reset(), labels(map): handle, get(): number }
//   histogram(name, opts?) -> { observe(v, labels?), reset(), labels(map): handle,
//                                get(): { count, sum } }
//   getSnapshot(): RegistrySnapshot   // { counters: [...], gauges: [...], histograms: [...] }
//   clear(): void                       // test-only
//
// `opts` may include `help` (string), `labelNames` (string[]), and (histograms)
// `buckets` (number[]). `RegistrySnapshot` entries have shape
// `{ name, value, labels }` for counter/gauge; histogram entries surface a
// `{ count, sum, buckets }` value, mirroring the upstream type.
//
// Defensive prom-client import: any failure in prom-client (lib missing,
// registry collision, etc.) collapses to no-op stubs that mirror the
// prom-client surface — never crashes the process. Mirrors the pattern in
// `src/observability/cluster-metrics.js` and `src/observability/metrics.js`.

let promClient;
try { promClient = require('prom-client'); }
catch (_) { /* handled below */ }

// Either the require above threw, or it returned a falsy module (e.g., test
// poisoned the require cache). Either way, install no-op stubs so the adapter
// surface stays callable. The adapter's per-method paths additionally check
// `this._broken` so callers that hit the gauge/counter/histogram constructors
// don't crash even on partial breakage.
if (!promClient || !promClient.Registry) {
  const noop = () => {};
  const stub = { inc: noop, dec: noop, set: noop, observe: noop, labels: () => stub, reset: noop };
  class StubRegistry {
    constructor() { this.contentType = 'text/plain'; }
    registerMetric() {}
    removeSingleMetric() {}
    getSingleMetric() { return null; }
    getMetricsAsJSON() { return []; }
    metrics() { return ''; }
    resetMetrics() {}
    clear() {}
  }
  promClient = {
    Registry:  StubRegistry,
    Gauge:     class { constructor() {} inc(){} dec(){} set(){} reset(){} labels(){ return stub; } get(){ return { values: [] }; } },
    Counter:   class { constructor() {} inc(){} reset(){}        labels(){ return stub; } get(){ return { values: [] }; } },
    Histogram: class { constructor() {} observe(){} reset(){}    labels(){ return stub; } get(){ return { values: [] }; } }
  };
  log.warn('prom-client not installed, metrics adapter is no-op');
}

// Defensive flag: when prom-client itself is broken (loaded but throws on
// construction, mock-undefined in tests, etc.) we degrade to a fully
// in-memory stub so callers still get a working surface.
function safeInstantiate(fn) {
  try { return fn(); }
  catch (err) {
    return null;
  }
}

// Build a key from a label map for storing per-label-set state. Matches
// prom-client's "name{k=\"v\",k2=\"v2\"}" mangling so the snapshot view and
// any downstream debugging line up with prom-client's text output.
function labelKey(labelNames, labels) {
  if (!labelNames || labelNames.length === 0) return '';
  const parts = [];
  for (const k of labelNames) {
    const v = labels && labels[k] != null ? String(labels[k]) : '';
    parts.push(`${k}="${v}"`);
  }
  return parts.join(',');
}

// Distributed-core histograms accept an optional `buckets` override; otherwise
// use prom-client's standard buckets (matches `index.d.ts` defaults).
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

class PromMetricsRegistry {
  /**
   * @param {object} [options]
   * @param {object} [options.promRegistry] - shared prom-client Registry to attach metrics to.
   *   Required for metrics to surface on the SFU's /metrics endpoint. When omitted,
   *   creates a private Registry (useful for tests).
   */
  constructor(options = {}) {
    this.promRegistry =
      options.promRegistry ||
      safeInstantiate(() => new promClient.Registry()) ||
      null;
    // _broken means prom-client itself is missing or its Registry constructor
    // failed; per-metric paths skip prom-client allocation entirely and
    // operate purely off the in-memory stores so callers still see
    // round-trippable state via getSnapshot()/get().
    this._broken = !this.promRegistry;

    // Caches keyed by metric name. Each cache entry stores both the prom-client
    // metric instance (for write paths) and the local label-key index used by
    // get()/getSnapshot() so we don't have to round-trip through prom-client's
    // JSON shape on every read.
    this._counters = new Map();
    this._gauges = new Map();
    this._histograms = new Map();
  }

  // ----- counter --------------------------------------------------------------

  counter(name, opts = {}) {
    let entry = this._counters.get(name);
    if (!entry) {
      const labelNames = Array.isArray(opts.labelNames) ? opts.labelNames.slice() : [];
      const help = opts.help || name;
      const metric = this._broken
        ? null
        : safeInstantiate(() => {
            const existing = this.promRegistry.getSingleMetric &&
              this.promRegistry.getSingleMetric(name);
            if (existing) return existing;
            return new promClient.Counter({
              name, help, labelNames,
              registers: [this.promRegistry]
            });
          });
      entry = { metric, labelNames, values: new Map() };
      this._counters.set(name, entry);
    }
    return this._buildCounterHandle(entry);
  }

  _buildCounterHandle(entry) {
    const self = this;
    const handle = {
      inc(value = 1, labels) {
        const v = Number.isFinite(value) ? value : 1;
        const key = labelKey(entry.labelNames, labels || {});
        entry.values.set(key, (entry.values.get(key) || 0) + v);
        if (entry.metric) {
          try {
            if (entry.labelNames.length > 0 && labels) {
              entry.metric.labels(labels).inc(v);
            } else {
              entry.metric.inc(v);
            }
          } catch (_) { /* swallow — never crash on metric write */ }
        }
      },
      reset() {
        entry.values.clear();
        if (entry.metric && typeof entry.metric.reset === 'function') {
          try { entry.metric.reset(); } catch (_) {}
        }
      },
      labels(map) {
        return self._labeledCounterHandle(entry, map || {});
      },
      get() {
        // Without labels: total (sum of all label series) — matches the
        // expectation that get() returns "current value" for the metric.
        let total = 0;
        for (const v of entry.values.values()) total += v;
        return total;
      }
    };
    return handle;
  }

  _labeledCounterHandle(entry, fixedLabels) {
    const key = labelKey(entry.labelNames, fixedLabels);
    return {
      inc: (value = 1) => {
        const v = Number.isFinite(value) ? value : 1;
        entry.values.set(key, (entry.values.get(key) || 0) + v);
        if (entry.metric) {
          try { entry.metric.labels(fixedLabels).inc(v); } catch (_) {}
        }
      },
      reset: () => {
        entry.values.delete(key);
        // prom-client doesn't expose per-label reset on Counter; full reset
        // is intentionally avoided here so labelled handles don't blow away
        // sibling series.
      },
      get: () => entry.values.get(key) || 0
    };
  }

  // ----- gauge ----------------------------------------------------------------

  gauge(name, opts = {}) {
    let entry = this._gauges.get(name);
    if (!entry) {
      const labelNames = Array.isArray(opts.labelNames) ? opts.labelNames.slice() : [];
      const help = opts.help || name;
      const metric = this._broken
        ? null
        : safeInstantiate(() => {
            const existing = this.promRegistry.getSingleMetric &&
              this.promRegistry.getSingleMetric(name);
            if (existing) return existing;
            return new promClient.Gauge({
              name, help, labelNames,
              registers: [this.promRegistry]
            });
          });
      entry = { metric, labelNames, values: new Map() };
      this._gauges.set(name, entry);
    }
    return this._buildGaugeHandle(entry);
  }

  _buildGaugeHandle(entry) {
    const self = this;
    return {
      set(value, labels) {
        const v = Number.isFinite(value) ? value : 0;
        const key = labelKey(entry.labelNames, labels || {});
        entry.values.set(key, v);
        if (entry.metric) {
          try {
            if (entry.labelNames.length > 0 && labels) {
              entry.metric.labels(labels).set(v);
            } else {
              entry.metric.set(v);
            }
          } catch (_) {}
        }
      },
      inc(value = 1, labels) {
        const v = Number.isFinite(value) ? value : 1;
        const key = labelKey(entry.labelNames, labels || {});
        entry.values.set(key, (entry.values.get(key) || 0) + v);
        if (entry.metric) {
          try {
            if (entry.labelNames.length > 0 && labels) {
              entry.metric.labels(labels).inc(v);
            } else {
              entry.metric.inc(v);
            }
          } catch (_) {}
        }
      },
      dec(value = 1, labels) {
        const v = Number.isFinite(value) ? value : 1;
        const key = labelKey(entry.labelNames, labels || {});
        entry.values.set(key, (entry.values.get(key) || 0) - v);
        if (entry.metric) {
          try {
            if (entry.labelNames.length > 0 && labels) {
              entry.metric.labels(labels).dec(v);
            } else {
              entry.metric.dec(v);
            }
          } catch (_) {}
        }
      },
      reset() {
        entry.values.clear();
        if (entry.metric && typeof entry.metric.reset === 'function') {
          try { entry.metric.reset(); } catch (_) {}
        }
      },
      labels(map) {
        return self._labeledGaugeHandle(entry, map || {});
      },
      get() {
        // For unlabeled metric: the single value. For labeled: the most
        // recent value across all series (rarely useful but matches the
        // documented "get(): number" shape).
        if (entry.labelNames.length === 0) {
          return entry.values.get('') || 0;
        }
        let last = 0;
        for (const v of entry.values.values()) last = v;
        return last;
      }
    };
  }

  _labeledGaugeHandle(entry, fixedLabels) {
    const key = labelKey(entry.labelNames, fixedLabels);
    return {
      set: (value) => {
        const v = Number.isFinite(value) ? value : 0;
        entry.values.set(key, v);
        if (entry.metric) {
          try { entry.metric.labels(fixedLabels).set(v); } catch (_) {}
        }
      },
      inc: (value = 1) => {
        const v = Number.isFinite(value) ? value : 1;
        entry.values.set(key, (entry.values.get(key) || 0) + v);
        if (entry.metric) {
          try { entry.metric.labels(fixedLabels).inc(v); } catch (_) {}
        }
      },
      dec: (value = 1) => {
        const v = Number.isFinite(value) ? value : 1;
        entry.values.set(key, (entry.values.get(key) || 0) - v);
        if (entry.metric) {
          try { entry.metric.labels(fixedLabels).dec(v); } catch (_) {}
        }
      },
      reset: () => {
        entry.values.delete(key);
      },
      get: () => entry.values.get(key) || 0
    };
  }

  // ----- histogram ------------------------------------------------------------

  histogram(name, opts = {}) {
    let entry = this._histograms.get(name);
    if (!entry) {
      const labelNames = Array.isArray(opts.labelNames) ? opts.labelNames.slice() : [];
      const help = opts.help || name;
      const buckets = Array.isArray(opts.buckets) && opts.buckets.length > 0
        ? opts.buckets.slice()
        : DEFAULT_BUCKETS.slice();
      const metric = this._broken
        ? null
        : safeInstantiate(() => {
            const existing = this.promRegistry.getSingleMetric &&
              this.promRegistry.getSingleMetric(name);
            if (existing) return existing;
            return new promClient.Histogram({
              name, help, labelNames, buckets,
              registers: [this.promRegistry]
            });
          });
      entry = { metric, labelNames, buckets, observations: new Map() };
      this._histograms.set(name, entry);
    }
    return this._buildHistogramHandle(entry);
  }

  _recordObservation(entry, key, value) {
    let series = entry.observations.get(key);
    if (!series) {
      series = { count: 0, sum: 0, bucketCounts: new Array(entry.buckets.length).fill(0) };
      entry.observations.set(key, series);
    }
    series.count += 1;
    series.sum += value;
    for (let i = 0; i < entry.buckets.length; i++) {
      if (value <= entry.buckets[i]) series.bucketCounts[i] += 1;
    }
  }

  _buildHistogramHandle(entry) {
    const self = this;
    return {
      observe(value, labels) {
        const v = Number.isFinite(value) ? value : 0;
        const key = labelKey(entry.labelNames, labels || {});
        self._recordObservation(entry, key, v);
        if (entry.metric) {
          try {
            if (entry.labelNames.length > 0 && labels) {
              entry.metric.labels(labels).observe(v);
            } else {
              entry.metric.observe(v);
            }
          } catch (_) {}
        }
      },
      reset() {
        entry.observations.clear();
        if (entry.metric && typeof entry.metric.reset === 'function') {
          try { entry.metric.reset(); } catch (_) {}
        }
      },
      labels(map) {
        return self._labeledHistogramHandle(entry, map || {});
      },
      get() {
        // Aggregate count/sum across every label series (the spec asks for
        // `{ count, sum }` here; per-series detail lives in getSnapshot()).
        let count = 0;
        let sum = 0;
        for (const s of entry.observations.values()) {
          count += s.count;
          sum += s.sum;
        }
        return { count, sum };
      }
    };
  }

  _labeledHistogramHandle(entry, fixedLabels) {
    const key = labelKey(entry.labelNames, fixedLabels);
    const self = this;
    return {
      observe: (value) => {
        const v = Number.isFinite(value) ? value : 0;
        self._recordObservation(entry, key, v);
        if (entry.metric) {
          try { entry.metric.labels(fixedLabels).observe(v); } catch (_) {}
        }
      },
      reset: () => {
        entry.observations.delete(key);
      },
      get: () => {
        const s = entry.observations.get(key);
        return { count: s ? s.count : 0, sum: s ? s.sum : 0 };
      }
    };
  }

  // ----- snapshot -------------------------------------------------------------

  /**
   * Returns a `RegistrySnapshot` mirroring distributed-core's monitoring type:
   *   { counters: [{ name, value, labels }],
   *     gauges:   [{ name, value, labels }],
   *     histograms: [{ name, labels, value: { count, sum, buckets } }] }
   *
   * Provided for cross-team handoff readability — kernel code may consume
   * snapshots without taking a runtime dep on prom-client.
   */
  getSnapshot() {
    const snap = { counters: [], gauges: [], histograms: [] };

    for (const [name, entry] of this._counters) {
      for (const [key, value] of entry.values) {
        snap.counters.push({ name, value, labels: parseLabelKey(entry.labelNames, key) });
      }
    }
    for (const [name, entry] of this._gauges) {
      for (const [key, value] of entry.values) {
        snap.gauges.push({ name, value, labels: parseLabelKey(entry.labelNames, key) });
      }
    }
    for (const [name, entry] of this._histograms) {
      for (const [key, series] of entry.observations) {
        const buckets = entry.buckets.map((le, i) => ({ le, count: series.bucketCounts[i] }));
        snap.histograms.push({
          name,
          labels: parseLabelKey(entry.labelNames, key),
          value: { count: series.count, sum: series.sum, buckets }
        });
      }
    }
    return snap;
  }

  /**
   * Removes every metric tracked by this adapter. Test-only — callers should
   * never invoke this on a live registry serving /metrics.
   */
  clear() {
    if (this.promRegistry && typeof this.promRegistry.removeSingleMetric === 'function') {
      for (const name of this._counters.keys()) {
        try { this.promRegistry.removeSingleMetric(name); } catch (_) {}
      }
      for (const name of this._gauges.keys()) {
        try { this.promRegistry.removeSingleMetric(name); } catch (_) {}
      }
      for (const name of this._histograms.keys()) {
        try { this.promRegistry.removeSingleMetric(name); } catch (_) {}
      }
    }
    this._counters.clear();
    this._gauges.clear();
    this._histograms.clear();
  }
}

// Reverses labelKey() to produce { k: v } for snapshots. Trades a tiny amount
// of CPU on snapshot reads for never having to keep two parallel maps of label
// values.
function parseLabelKey(labelNames, key) {
  if (!labelNames || labelNames.length === 0 || !key) return {};
  const out = {};
  // key looks like 'k="v",k2="v2"'. labelNames preserves order, so we can
  // walk the parts positionally without regex.
  const parts = key.split(',');
  for (let i = 0; i < labelNames.length && i < parts.length; i++) {
    const part = parts[i];
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    let v = part.slice(eq + 1);
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[labelNames[i]] = v;
  }
  return out;
}

module.exports = {
  PromMetricsRegistry,
  // Exported for tests / advanced callers that want to introspect the
  // label-key mangling without instantiating a registry.
  _labelKey: labelKey,
  _parseLabelKey: parseLabelKey,
  _DEFAULT_BUCKETS: DEFAULT_BUCKETS
};
