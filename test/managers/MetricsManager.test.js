/**
 * Unit tests for MetricsManager threshold checking and event emission (hub#622).
 *
 * Covers:
 *   - checkThresholds() for all states (normal, scale-up, scale-down, critical)
 *   - Event emission and listener registration
 *   - Cooldown enforcement for scaling decisions
 *   - State transitions
 */

'use strict';

const assert = require('assert');
const MetricsManager = require('../../src/managers/MetricsManager');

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

async function testCheckThresholdsCritical() {
  const mgr = new MetricsManager('node1');
  let emitted = null;
  mgr.on('critical-load', (data) => { emitted = data; });

  mgr.checkThresholds(95);

  assert.strictEqual(mgr.lastAlertState, 'critical');
  assert.ok(emitted, 'critical-load event should fire');
  assert.strictEqual(emitted.nodeId, 'node1');
  assert.strictEqual(emitted.load, 95);
  assert.strictEqual(emitted.threshold, 90);
}

async function testCheckThresholdsScaleUp() {
  const mgr = new MetricsManager('node2');
  let emitted = null;
  mgr.on('scale-up', (data) => { emitted = data; });

  mgr.checkThresholds(80);

  assert.strictEqual(mgr.lastAlertState, 'scale-up');
  assert.ok(emitted, 'scale-up event should fire');
  assert.strictEqual(emitted.load, 80);
  assert.strictEqual(emitted.threshold, 75);
}

async function testCheckThresholdsScaleDown() {
  const mgr = new MetricsManager('node3');
  // Scale-down is suppressed on a solo node (e0f012c); model a 2-node cluster.
  mgr._clusterSize = 2;
  let emitted = null;
  mgr.on('scale-down', (data) => { emitted = data; });

  mgr.checkThresholds(15);

  assert.strictEqual(mgr.lastAlertState, 'scale-down');
  assert.ok(emitted, 'scale-down event should fire');
  assert.strictEqual(emitted.load, 15);
  assert.strictEqual(emitted.threshold, 20);
}

async function testCheckThresholdsNormal() {
  const mgr = new MetricsManager('node4');
  let emitted = null;
  mgr.on('load-normal', (data) => { emitted = data; });

  mgr.checkThresholds(50);

  assert.strictEqual(mgr.lastAlertState, 'normal');
  assert.ok(emitted, 'load-normal event should fire');
  assert.strictEqual(emitted.load, 50);
}

async function testCooldownPreventsScaleUp() {
  const mgr = new MetricsManager('node5');
  mgr.scalingCooldown = 1000; // 1s cooldown
  let count = 0;
  mgr.on('scale-up', () => { count++; });

  mgr.checkThresholds(80); // First scale-up
  mgr.lastAlertState = null; // Reset alert state to allow re-emit check
  mgr.checkThresholds(82); // Second scale-up attempt (should be blocked by cooldown)

  assert.strictEqual(count, 1, 'scale-up should fire once, second blocked by cooldown');
}

async function testCooldownPreventsScaleDown() {
  const mgr = new MetricsManager('node6');
  mgr._clusterSize = 2; // scale-down is suppressed on a solo node
  mgr.scalingCooldown = 1000; // 1s cooldown
  let count = 0;
  mgr.on('scale-down', () => { count++; });

  mgr.checkThresholds(10); // First scale-down
  mgr.lastAlertState = null; // Reset alert state
  mgr.checkThresholds(8); // Second scale-down attempt (should be blocked)

  assert.strictEqual(count, 1, 'scale-down should fire once, second blocked by cooldown');
}

async function testCooldownAllowsScaleAfterDelay() {
  const mgr = new MetricsManager('node7');
  mgr.scalingCooldown = 50; // 50ms cooldown
  let count = 0;
  mgr.on('scale-up', () => { count++; });

  mgr.checkThresholds(80); // First scale-up
  mgr.lastAlertState = null; // Reset alert state

  await new Promise(resolve => setTimeout(resolve, 60)); // Wait past cooldown

  mgr.checkThresholds(82); // Second scale-up (should succeed)

  assert.strictEqual(count, 2, 'scale-up should fire twice after cooldown expires');
}

async function testCriticalBypassesCooldown() {
  const mgr = new MetricsManager('node8');
  mgr.scalingCooldown = 10000; // 10s cooldown
  let criticalCount = 0;
  mgr.on('critical-load', () => { criticalCount++; });

  mgr.checkThresholds(80); // Trigger scale-up (sets lastScalingEvent)
  mgr.lastAlertState = null; // Reset to allow critical
  mgr.checkThresholds(95); // Critical (should fire immediately, not blocked by cooldown)

  assert.strictEqual(criticalCount, 1, 'critical-load should fire regardless of cooldown');
}

async function testStateTransitionNoReemit() {
  const mgr = new MetricsManager('node9');
  let count = 0;
  mgr.on('scale-up', () => { count++; });

  mgr.checkThresholds(80); // First scale-up
  mgr.checkThresholds(82); // Still scale-up (same state, should not re-emit)

  assert.strictEqual(count, 1, 'same state should not re-emit');
}

async function testEventEmissionMultipleListeners() {
  const mgr = new MetricsManager('node10');
  let count1 = 0, count2 = 0;
  mgr.on('scale-up', () => { count1++; });
  mgr.on('scale-up', () => { count2++; });

  mgr.checkThresholds(80);

  assert.strictEqual(count1, 1, 'listener 1 should fire');
  assert.strictEqual(count2, 1, 'listener 2 should fire');
}

async function testListenerErrorIsolation() {
  const mgr = new MetricsManager('node11');
  let count = 0;
  mgr.on('scale-up', () => { throw new Error('listener crash'); });
  mgr.on('scale-up', () => { count++; });

  mgr.checkThresholds(80);

  assert.strictEqual(count, 1, 'second listener should still fire after first throws');
}

async function testSetThresholds() {
  const mgr = new MetricsManager('node12');
  mgr.setThresholds({ scaleUpLoad: 85, criticalLoad: 95 });

  assert.strictEqual(mgr.thresholds.scaleUpLoad, 85);
  assert.strictEqual(mgr.thresholds.criticalLoad, 95);
  assert.strictEqual(mgr.thresholds.scaleDownLoad, 20, 'unchanged threshold preserved');
}

(async () => {
  const results = [];
  results.push(await runTest('checkThresholds critical state', testCheckThresholdsCritical));
  results.push(await runTest('checkThresholds scale-up state', testCheckThresholdsScaleUp));
  results.push(await runTest('checkThresholds scale-down state', testCheckThresholdsScaleDown));
  results.push(await runTest('checkThresholds normal state', testCheckThresholdsNormal));
  results.push(await runTest('cooldown prevents scale-up', testCooldownPreventsScaleUp));
  results.push(await runTest('cooldown prevents scale-down', testCooldownPreventsScaleDown));
  results.push(await runTest('cooldown allows scale after delay', testCooldownAllowsScaleAfterDelay));
  results.push(await runTest('critical bypasses cooldown', testCriticalBypassesCooldown));
  results.push(await runTest('state transition no re-emit', testStateTransitionNoReemit));
  results.push(await runTest('event emission multiple listeners', testEventEmissionMultipleListeners));
  results.push(await runTest('listener error isolation', testListenerErrorIsolation));
  results.push(await runTest('setThresholds updates config', testSetThresholds));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} tests passed`);
  process.exit(passed === total ? 0 : 1);
})();
