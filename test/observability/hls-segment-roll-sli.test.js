/**
 * Unit test for hub#1356 — HLS segment-roll SLI helpers.
 *
 * Verifies:
 *   - setHlsSecondsSinceRoll updates the gauge with the labeled value.
 *   - incHlsSegmentWatchdog increments the counter.
 *   - clearHlsSession removes the gauge series (so closed sessions don't
 *     latch the SfuHlsSegmentsNotRolling alert).
 *   - Helpers tolerate falsy/invalid inputs without throwing (defensive).
 *
 * Run with: node test/observability/hls-segment-roll-sli.test.js
 */

'use strict';

const assert = require('assert');

// Set NODE_ID before requiring metrics so nodeLabel() returns a stable value.
process.env.NODE_ID = 'sfu-test-1356';

const metrics = require('../../src/observability/metrics');

function getMetricRows(metricName) {
  const all = metrics.register.getMetricsAsJSON
    ? null
    : null;
  // prom-client returns metrics as Promise<JSON-shaped> in modern versions,
  // sync in older. Use a one-shot scrape against the registry's text format.
  return null;
}

async function readGauge(name) {
  const json = await metrics.register.getMetricsAsJSON();
  return json.find((m) => m.name === name);
}

async function readCounter(name) {
  return readGauge(name); // same JSON shape
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

async function testGaugeSetsAndClears() {
  metrics.clearHlsSession('arn:test:1356:gauge'); // start clean

  metrics.setHlsSecondsSinceRoll('arn:test:1356:gauge', 4.5);
  const after = await readGauge('sfu_hls_segment_seconds_since_last_roll');
  assert.ok(after, 'gauge metric present after set');
  assert.ok(after.values.length > 0, 'at least one labeled row');
  const row = after.values.find((v) => v.labels.node_id === 'sfu-test-1356');
  assert.ok(row, 'row labelled by node_id present');
  assert.strictEqual(row.value, 4.5, 'gauge value matches the set');

  metrics.clearHlsSession('arn:test:1356:gauge');
  const cleared = await readGauge('sfu_hls_segment_seconds_since_last_roll');
  const stillThere = (cleared.values || []).find(
    (v) => v.labels.node_id === 'sfu-test-1356' && v.labels.arn_hash === row.labels.arn_hash
  );
  assert.strictEqual(stillThere, undefined, 'gauge row removed after clearHlsSession');
}

async function testWatchdogCounterIncrements() {
  // Pre-snapshot the counter (other tests may have nudged it).
  const before = await readCounter('sfu_hls_segment_watchdog_total');
  const labelFor = (arn_hash) => (before.values || []).find(
    (v) => v.labels.node_id === 'sfu-test-1356' && v.labels.arn_hash === arn_hash
  );

  metrics.incHlsSegmentWatchdog('arn:test:1356:watchdog');
  metrics.incHlsSegmentWatchdog('arn:test:1356:watchdog');

  const after = await readCounter('sfu_hls_segment_watchdog_total');
  const sample = (after.values || []).find((v) => v.labels.node_id === 'sfu-test-1356');
  assert.ok(sample, 'counter row present after inc');
  const beforeRow = labelFor(sample.labels.arn_hash);
  const baseline = beforeRow ? beforeRow.value : 0;
  assert.strictEqual(sample.value, baseline + 2, 'counter advanced by 2');
}

async function testDefensiveInputs() {
  // None of these should throw or pollute the registry.
  metrics.setHlsSecondsSinceRoll(null, 5);
  metrics.setHlsSecondsSinceRoll('arn:test:1356:bad', NaN);
  metrics.setHlsSecondsSinceRoll('arn:test:1356:bad', -1);
  metrics.setHlsSecondsSinceRoll('arn:test:1356:bad', 'oops');
  metrics.incHlsSegmentWatchdog(null);
  metrics.clearHlsSession(null);
  metrics.clearHlsSession(undefined);
  // If we got here, all the defensive paths returned cleanly.
  assert.ok(true);
}

async function main() {
  console.log('hub#1356 HLS segment-roll SLI helpers:');
  await runTest('setHlsSecondsSinceRoll → gauge labeled value + clear removes it', testGaugeSetsAndClears);
  await runTest('incHlsSegmentWatchdog increments counter per arn_hash', testWatchdogCounterIncrements);
  await runTest('defensive: null/NaN/negative/string inputs swallowed', testDefensiveInputs);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
