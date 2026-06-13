/**
 * Unit tests for self-healing and self-scaling features.
 * These run without a live cluster or Redis.
 */

const assert = require('assert');

// ── Circuit Breaker ──────────────────────────────────────────────────────────
function testCircuitBreaker() {
  const { CircuitBreaker } = require('../src/utils/http');

  console.log('  Circuit breaker – starts CLOSED');
  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 200 });
  assert.strictEqual(cb.getState('host:3001'), 'CLOSED');
  assert.ok(cb.canRequest('host:3001'));

  console.log('  Circuit breaker – opens after threshold failures');
  cb.recordFailure('host:3001');
  cb.recordFailure('host:3001');
  assert.strictEqual(cb.getState('host:3001'), 'CLOSED'); // 2 < 3
  cb.recordFailure('host:3001');
  assert.strictEqual(cb.getState('host:3001'), 'OPEN');
  assert.ok(!cb.canRequest('host:3001'));

  console.log('  Circuit breaker – success resets to CLOSED');
  const cb2 = new CircuitBreaker({ failureThreshold: 2, resetTimeout: 50 });
  cb2.recordFailure('a');
  cb2.recordFailure('a');
  assert.strictEqual(cb2.getState('a'), 'OPEN');
  // Simulate reset timeout elapsed
  cb2._getCircuit('a').lastFailureTime = Date.now() - 100;
  assert.ok(cb2.canRequest('a')); // transitions to HALF_OPEN
  assert.strictEqual(cb2.getState('a'), 'HALF_OPEN');
  cb2.recordSuccess('a');
  assert.strictEqual(cb2.getState('a'), 'CLOSED');

  console.log('  Circuit breaker – getStats returns all circuits');
  const stats = cb.getStats();
  assert.ok('host:3001' in stats);
  assert.strictEqual(stats['host:3001'].state, 'OPEN');

  console.log('  Circuit breaker – independent per key');
  assert.strictEqual(cb.getState('other:9999'), 'CLOSED');
  assert.ok(cb.canRequest('other:9999'));

  console.log('  [PASS] Circuit breaker tests');
}

// ── HTTP Timeout ─────────────────────────────────────────────────────────────
async function testHttpTimeout() {
  const { makeHttpRequest } = require('../src/utils/http');

  console.log('  HTTP timeout – rejects on unreachable host');
  try {
    // Port 1 is almost certainly not listening; 500ms timeout to keep test fast
    await makeHttpRequest({
      hostname: '127.0.0.1',
      port: 1,
      path: '/',
      method: 'GET',
      timeout: 500,
    });
    assert.fail('Expected request to fail');
  } catch (err) {
    // Either a connection-refused error or a timeout – both are acceptable
    assert.ok(err.message.length > 0);
  }

  console.log('  [PASS] HTTP timeout tests');
}

// ── Auto-Scaling Thresholds ──────────────────────────────────────────────────
function testAutoScaling() {
  const MetricsManager = require('../src/managers/MetricsManager');

  console.log('  Auto-scaling – emits scale-up event');
  const mm = new MetricsManager('test-node');
  const events = [];
  mm.on('scale-up', (data) => events.push({ type: 'scale-up', ...data }));
  mm.on('scale-down', (data) => events.push({ type: 'scale-down', ...data }));
  mm.on('critical-load', (data) => events.push({ type: 'critical-load', ...data }));
  mm.on('load-normal', (data) => events.push({ type: 'load-normal', ...data }));

  mm.checkThresholds(80); // above scaleUpLoad (75)
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, 'scale-up');
  assert.strictEqual(events[0].nodeId, 'test-node');
  assert.strictEqual(events[0].load, 80);

  console.log('  Auto-scaling – debounces duplicate state');
  mm.checkThresholds(80);
  assert.strictEqual(events.length, 1); // no new event

  console.log('  Auto-scaling – emits critical-load');
  mm.checkThresholds(95);
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[1].type, 'critical-load');

  console.log('  Auto-scaling – emits load-normal');
  mm.checkThresholds(50);
  assert.strictEqual(events.length, 3);
  assert.strictEqual(events[2].type, 'load-normal');

  console.log('  Auto-scaling – setThresholds merges');
  mm.setThresholds({ criticalLoad: 95 });
  assert.strictEqual(mm.thresholds.criticalLoad, 95);
  assert.strictEqual(mm.thresholds.scaleUpLoad, 75); // unchanged

  console.log('  Auto-scaling – registerWebhook adds URL');
  mm.registerWebhook('http://example.com/hook');
  assert.strictEqual(mm.webhooks.length, 1);

  console.log('  Auto-scaling – scale-down with cooldown');
  const mm2 = new MetricsManager('test-node-2');
  mm2.scalingCooldown = 0; // disable cooldown for test
  mm2._clusterSize = 2;   // must be >1 or MetricsManager skips scale-down on solo node
  const events2 = [];
  mm2.on('scale-down', (data) => events2.push(data));
  mm2.checkThresholds(10);
  assert.strictEqual(events2.length, 1);

  console.log('  [PASS] Auto-scaling tests');
}

// ── Worker Crash Recovery (structural test) ──────────────────────────────────
function testWorkerRecoveryStructure() {
  const Application = require('../src/app');

  console.log('  Worker recovery – restartWorker method exists');
  const app = new Application();
  assert.strictEqual(typeof app.restartWorker, 'function');

  console.log('  [PASS] Worker recovery structure tests');
}

// ── Runner ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('\nSelf-Healing & Self-Scaling Tests\n');

  let failed = 0;

  const tests = [
    ['Circuit Breaker', testCircuitBreaker],
    ['HTTP Timeout', testHttpTimeout],
    ['Auto-Scaling Thresholds', testAutoScaling],
    ['Worker Recovery Structure', testWorkerRecoveryStructure],
  ];

  for (const [name, fn] of tests) {
    try {
      console.log(`\n--- ${name} ---`);
      await fn();
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.message}`);
      failed++;
    }
  }

  console.log(`\n========================================`);
  console.log(`Results: ${tests.length - failed}/${tests.length} passed`);
  console.log(`========================================\n`);

  process.exit(failed > 0 ? 1 : 0);
}

main();
