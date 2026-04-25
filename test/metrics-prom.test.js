/**
 * Unit tests for src/cluster/metrics-prom.js — the prom-client bridge for the
 * distributed-core MetricsRegistry interface.
 *
 * Mirrors the console-PASS style of test/cluster-metrics.test.js. Run with:
 *   node test/metrics-prom.test.js
 */

const assert = require('assert');
const path = require('path');

const ADAPTER_PATH = require.resolve(
  path.join(__dirname, '..', 'src', 'cluster', 'metrics-prom.js')
);

function freshAdapter() {
  delete require.cache[ADAPTER_PATH];
  return require(ADAPTER_PATH);
}

async function main() {
  let failed = 0;
  const tests = [];

  tests.push(['metrics-prom – counter increments surface in prom-client text output', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const c = reg.counter('dcore_test_counter_total', { help: 'test counter' });
    c.inc();
    c.inc(4);

    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_counter_total\b[^\n]*\s5\b/m.test(text),
      `expected counter to appear with value 5 in /metrics output, got:\n${text}`);
    assert.strictEqual(c.get(), 5, 'counter.get() should return 5');
  }]);

  tests.push(['metrics-prom – counter labels handle round-trips', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const c = reg.counter('dcore_test_labeled_total', {
      help: 'labeled counter',
      labelNames: ['kind']
    });
    const handle = c.labels({ kind: 'foo' });
    handle.inc();
    handle.inc(2);

    assert.strictEqual(handle.get(), 3, 'labeled handle.get() should return 3');

    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_labeled_total\{kind="foo"\}\s+3/.test(text),
      `expected labeled counter series in /metrics, got:\n${text}`);
  }]);

  tests.push(['metrics-prom – gauge with labels round-trips', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const g = reg.gauge('dcore_test_gauge', {
      help: 'test gauge',
      labelNames: ['node']
    });
    g.set(7, { node: 'sfu1' });
    g.set(3, { node: 'sfu2' });
    g.inc(1, { node: 'sfu1' });
    g.dec(1, { node: 'sfu2' });

    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_gauge\{node="sfu1"\}\s+8/.test(text),
      `expected sfu1 gauge=8, got:\n${text}`);
    assert.ok(/dcore_test_gauge\{node="sfu2"\}\s+2/.test(text),
      `expected sfu2 gauge=2, got:\n${text}`);

    const sfu1 = g.labels({ node: 'sfu1' });
    assert.strictEqual(sfu1.get(), 8, 'labels(sfu1).get() should be 8');
  }]);

  tests.push(['metrics-prom – unlabeled gauge get/set/inc/dec', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const g = reg.gauge('dcore_test_unlabeled');
    g.set(10);
    g.inc(2);
    g.dec(5);

    assert.strictEqual(g.get(), 7, 'unlabeled gauge.get() should be 7');
    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_unlabeled\b[^\n]*\s7\b/m.test(text),
      `expected unlabeled gauge=7 in /metrics, got:\n${text}`);
  }]);

  tests.push(['metrics-prom – histogram observe surfaces _count and _sum', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const h = reg.histogram('dcore_test_histogram_seconds', {
      help: 'test histogram',
      buckets: [0.1, 0.5, 1, 5]
    });
    h.observe(0.05);
    h.observe(0.4);
    h.observe(2);

    const summary = h.get();
    assert.strictEqual(summary.count, 3, 'histogram.get().count should be 3');
    assert.ok(Math.abs(summary.sum - 2.45) < 1e-9,
      `histogram.get().sum should be 2.45, got ${summary.sum}`);

    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_histogram_seconds_count\b[^\n]*\s3\b/m.test(text),
      `expected _count=3 in /metrics, got:\n${text}`);
    assert.ok(/dcore_test_histogram_seconds_sum\b[^\n]*\s2\.45\b/m.test(text),
      `expected _sum=2.45 in /metrics, got:\n${text}`);
  }]);

  tests.push(['metrics-prom – histogram with labels via labels() handle', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    const h = reg.histogram('dcore_test_h_labeled_seconds', {
      help: 'labeled histogram',
      labelNames: ['op'],
      buckets: [0.1, 1]
    });
    const okHandle = h.labels({ op: 'claim' });
    okHandle.observe(0.05);
    okHandle.observe(0.5);

    const summary = okHandle.get();
    assert.strictEqual(summary.count, 2, 'labeled handle .get().count should be 2');
    assert.ok(Math.abs(summary.sum - 0.55) < 1e-9,
      `labeled handle .get().sum should be 0.55, got ${summary.sum}`);

    const text = await promRegistry.metrics();
    assert.ok(/dcore_test_h_labeled_seconds_count\{op="claim"\}\s+2/.test(text),
      `expected per-label _count, got:\n${text}`);
  }]);

  tests.push(['metrics-prom – getSnapshot() returns the documented shape', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    reg.counter('snap_counter_total', { labelNames: ['kind'] })
      .labels({ kind: 'a' })
      .inc(2);
    reg.gauge('snap_gauge', { labelNames: ['n'] }).set(9, { n: 'x' });
    reg.histogram('snap_hist', { buckets: [1, 5] }).observe(3);

    const snap = reg.getSnapshot();
    assert.ok(snap && typeof snap === 'object', 'snapshot should be an object');
    assert.ok(Array.isArray(snap.counters), 'snapshot.counters should be array');
    assert.ok(Array.isArray(snap.gauges), 'snapshot.gauges should be array');
    assert.ok(Array.isArray(snap.histograms), 'snapshot.histograms should be array');

    const counter = snap.counters.find((e) => e.name === 'snap_counter_total');
    assert.ok(counter, 'snap_counter_total should appear in snapshot');
    assert.strictEqual(counter.value, 2, 'counter snapshot value should be 2');
    assert.deepStrictEqual(counter.labels, { kind: 'a' }, 'counter labels should round-trip');

    const gauge = snap.gauges.find((e) => e.name === 'snap_gauge');
    assert.ok(gauge, 'snap_gauge should appear in snapshot');
    assert.strictEqual(gauge.value, 9, 'gauge snapshot value should be 9');
    assert.deepStrictEqual(gauge.labels, { n: 'x' }, 'gauge labels should round-trip');

    const hist = snap.histograms.find((e) => e.name === 'snap_hist');
    assert.ok(hist, 'snap_hist should appear in snapshot');
    assert.strictEqual(hist.value.count, 1, 'histogram snapshot count should be 1');
    assert.strictEqual(hist.value.sum, 3, 'histogram snapshot sum should be 3');
    assert.ok(Array.isArray(hist.value.buckets), 'histogram snapshot buckets should be array');
    assert.deepStrictEqual(
      hist.value.buckets,
      [{ le: 1, count: 0 }, { le: 5, count: 1 }],
      'histogram bucket counts should match'
    );
  }]);

  tests.push(['metrics-prom – clear() removes everything from prom registry', async () => {
    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const { PromMetricsRegistry } = freshAdapter();
    const reg = new PromMetricsRegistry({ promRegistry });

    reg.counter('to_clear_total').inc();
    reg.gauge('to_clear_gauge').set(1);

    assert.ok(promRegistry.getSingleMetric('to_clear_total'), 'counter should be registered');
    reg.clear();
    assert.strictEqual(promRegistry.getSingleMetric('to_clear_total'), undefined,
      'counter should be unregistered after clear()');
    const snap = reg.getSnapshot();
    assert.strictEqual(snap.counters.length, 0, 'snapshot.counters empty after clear');
    assert.strictEqual(snap.gauges.length, 0, 'snapshot.gauges empty after clear');
    assert.strictEqual(snap.histograms.length, 0, 'snapshot.histograms empty after clear');
  }]);

  tests.push(['metrics-prom – construction succeeds and ops are no-ops when prom-client is broken', async () => {
    // Mock-break prom-client by intercepting require for it. We use Node's
    // Module._resolveFilename + a require-cache trick so the adapter's defensive
    // try/catch sees prom-client as effectively missing/undefined.
    const promResolved = require.resolve('prom-client');
    const originalCacheEntry = require.cache[promResolved];

    // Replace the cached export with an undefined module — when the adapter
    // does `require('prom-client')`, it will get an empty exports object,
    // which fails the truthy / has-Registry check inside the adapter and
    // forces it onto the no-op stub path.
    require.cache[promResolved] = {
      id: promResolved,
      filename: promResolved,
      loaded: true,
      exports: undefined
    };

    let adapter;
    try {
      adapter = freshAdapter();
    } finally {
      // Restore prom-client cache for any subsequent tests.
      if (originalCacheEntry) require.cache[promResolved] = originalCacheEntry;
      else delete require.cache[promResolved];
    }

    const { PromMetricsRegistry } = adapter;
    const reg = new PromMetricsRegistry();   // no promRegistry passed

    // Every operation should succeed without throwing.
    const c = reg.counter('noop_counter_total', { labelNames: ['k'] });
    c.inc();
    c.inc(5, { k: 'a' });
    c.labels({ k: 'a' }).inc(2);
    c.reset();

    const g = reg.gauge('noop_gauge', { labelNames: ['n'] });
    g.set(1);
    g.inc(2);
    g.dec(1);
    g.labels({ n: 'x' }).set(10);
    g.reset();

    const h = reg.histogram('noop_hist', { buckets: [1, 5] });
    h.observe(3);
    h.labels({}).observe(0.5);
    h.reset();

    // Snapshot still works (operates entirely off the adapter's local state).
    const snap = reg.getSnapshot();
    assert.ok(snap && typeof snap === 'object', 'snapshot should still be returned');
    assert.ok(Array.isArray(snap.counters), 'snapshot.counters should be array even on broken prom-client');

    reg.clear();   // should not throw

    // Reload the real adapter so subsequent tests see the real prom-client.
    delete require.cache[ADAPTER_PATH];
  }]);

  tests.push(['metrics-prom – default histogram buckets match prom-client convention', async () => {
    const { PromMetricsRegistry, _DEFAULT_BUCKETS } = freshAdapter();
    assert.deepStrictEqual(
      _DEFAULT_BUCKETS,
      [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      'default buckets should match prom-client convention'
    );

    const promClient = require('prom-client');
    const promRegistry = new promClient.Registry();
    const reg = new PromMetricsRegistry({ promRegistry });
    reg.histogram('default_buckets_seconds').observe(0.2);
    const snap = reg.getSnapshot();
    const h = snap.histograms.find((e) => e.name === 'default_buckets_seconds');
    assert.ok(h, 'snapshot should include default_buckets_seconds');
    assert.strictEqual(h.value.buckets.length, _DEFAULT_BUCKETS.length,
      'histogram should use 11 default buckets when none specified');
  }]);

  tests.push(['metrics-prom – label-key mangling matches prom-client style', async () => {
    const { _labelKey } = freshAdapter();
    assert.strictEqual(_labelKey([], {}), '', 'no labels -> empty key');
    assert.strictEqual(_labelKey(['kind'], { kind: 'a' }), 'kind="a"', 'single label');
    assert.strictEqual(
      _labelKey(['kind', 'node'], { kind: 'a', node: 'sfu1' }),
      'kind="a",node="sfu1"',
      'multi-label preserves labelNames order'
    );
    assert.strictEqual(
      _labelKey(['kind'], {}),
      'kind=""',
      'missing label values stringify to empty'
    );
  }]);

  for (const [name, fn] of tests) {
    try {
      console.log(`\n--- ${name} ---`);
      await fn();
      console.log('  [OK]');
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.message}`);
      if (err.stack) console.error(err.stack);
      failed++;
    }
  }

  console.log(`\n========================================`);
  console.log(`Results: ${tests.length - failed}/${tests.length} passed`);
  console.log(`========================================\n`);

  process.exit(failed > 0 ? 1 : 0);
}

main();
