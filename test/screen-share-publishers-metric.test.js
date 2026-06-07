/**
 * Per-pod active-screen-share-publishers gauge.
 *
 * The WHIP handler calls incScreenSharePublishers when a `:screen`
 * sub-pid WHIP opens and decScreenSharePublishers on the last
 * producer-close for that WHIP. The gauge is read by /api/cluster/
 * snapshot's integrationHealth.screenSharePublishersActive and
 * surfaced in the dashboard tile.
 *
 * Test surface:
 *   - inc → gauge=1
 *   - inc + inc → gauge=2
 *   - dec back through 0 → gauge=0
 *   - dec when at 0 → stays at 0 (clamp; defends against the
 *     "double producer.close on the same :screen WHIP" race)
 *   - multiple inc/dec cycles preserve the invariant
 *   - gauge is registered with the right name + labels
 *
 * Run with: node test/screen-share-publishers-metric.test.js
 */

'use strict';

const assert = require('assert');
const metrics = require('../src/observability/metrics');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function gaugeValue() {
  if (!metrics.register || typeof metrics.register.getMetricsAsJSON !== 'function') {
    return null;
  }
  const snap = await metrics.register.getMetricsAsJSON();
  const entry = snap.find((m) => m.name === 'sfu_screen_share_publishers_active');
  if (!entry || !Array.isArray(entry.values) || entry.values.length === 0) return 0;
  // Single series per pod — single value.
  return Number(entry.values[0].value);
}

// ── Setup: ensure the gauge starts at 0 by draining any prior state.
// Other tests in the same process may have left the counter elevated.
async function reset() {
  for (let i = 0; i < 50; i++) metrics.decScreenSharePublishers();
}

async function testIncSetsGaugeToOne() {
  await reset();
  metrics.incScreenSharePublishers();
  assert.equal(await gaugeValue(), 1);
}

async function testInc2SetsGaugeToTwo() {
  await reset();
  metrics.incScreenSharePublishers();
  metrics.incScreenSharePublishers();
  assert.equal(await gaugeValue(), 2);
}

async function testDecAfterIncBringsGaugeBackToZero() {
  await reset();
  metrics.incScreenSharePublishers();
  metrics.decScreenSharePublishers();
  assert.equal(await gaugeValue(), 0);
}

async function testDecAtZeroIsClamped() {
  await reset();
  metrics.decScreenSharePublishers();
  metrics.decScreenSharePublishers();
  assert.equal(await gaugeValue(), 0,
    'dec at 0 must clamp — defends against double producer.close races');
}

async function testInterleavedIncDecPreservesInvariant() {
  await reset();
  metrics.incScreenSharePublishers();        // 1
  metrics.incScreenSharePublishers();        // 2
  metrics.decScreenSharePublishers();        // 1
  metrics.incScreenSharePublishers();        // 2
  metrics.decScreenSharePublishers();        // 1
  metrics.decScreenSharePublishers();        // 0
  metrics.decScreenSharePublishers();        // clamp 0
  metrics.incScreenSharePublishers();        // 1
  assert.equal(await gaugeValue(), 1);
}

async function testGaugeRegisteredWithCorrectShape() {
  if (!metrics.register || typeof metrics.register.getMetricsAsJSON !== 'function') {
    console.log('  (prom-client absent — skipping registry shape assertion)');
    return;
  }
  await reset();
  metrics.incScreenSharePublishers();
  const snap = await metrics.register.getMetricsAsJSON();
  const entry = snap.find((m) => m.name === 'sfu_screen_share_publishers_active');
  assert.ok(entry, 'gauge should be registered');
  assert.equal(entry.type, 'gauge');
  const sample = (entry.values || []).find((v) => v.value === 1);
  assert.ok(sample, 'a sample with value=1 should exist after inc');
  assert.ok(sample.labels && sample.labels.node_id, 'sample carries node_id label');
  await reset();
}

(async () => {
  const results = [
    await runTest('inc sets gauge to 1',                                       testIncSetsGaugeToOne),
    await runTest('two incs set gauge to 2',                                   testInc2SetsGaugeToTwo),
    await runTest('dec after inc brings gauge back to 0',                       testDecAfterIncBringsGaugeBackToZero),
    await runTest('dec at 0 is clamped (defends against duplicate close race)', testDecAtZeroIsClamped),
    await runTest('interleaved inc/dec preserves the invariant',                testInterleavedIncDecPreservesInvariant),
    await runTest('gauge is registered with sfu_screen_share_publishers_active + node_id label', testGaugeRegisteredWithCorrectShape),
  ];
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
