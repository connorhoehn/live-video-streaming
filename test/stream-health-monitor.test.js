'use strict';
/**
 * Unit tests for src/services/streamHealthMonitor.js (hub#2133).
 * Validates threshold logic and webhook event emission for
 * stream.health.degraded / stream.health.recovered.
 */

const assert = require('assert');
const StreamHealthMonitor = require('../src/services/streamHealthMonitor');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeDispatcher() {
  const emitted = [];
  return {
    emit: async (arn, type, payload) => { emitted.push({ arn, type, payload }); },
    emitted,
  };
}

function makeQoe(streams = []) {
  return { getStreamStats: () => streams };
}

function makeProducer({ roomId = 'arn:test', bitrate = 1_000_000, kind = 'video', fps = 30, keyframeIntervalSec = 2 } = {}) {
  return { role: 'producer', roomId, bitrate, kind, fps, keyframeIntervalSec };
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 3).join('\n'));
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('StreamHealthMonitor — lifecycle');

  await test('start/stop do not throw', () => {
    const m = new StreamHealthMonitor({ webhookDispatcher: makeDispatcher(), qoeCollector: makeQoe() });
    m.start();
    m.stop();
  });

  await test('start is idempotent', () => {
    const m = new StreamHealthMonitor({ webhookDispatcher: makeDispatcher(), qoeCollector: makeQoe() });
    m.start();
    const t1 = m._timer;
    m.start();
    assert.strictEqual(m._timer, t1, 'second start should not replace timer');
    m.stop();
  });

  await test('stop clears timer', () => {
    const m = new StreamHealthMonitor({ webhookDispatcher: makeDispatcher(), qoeCollector: makeQoe() });
    m.start();
    m.stop();
    assert.strictEqual(m._timer, null);
  });

  console.log('\nStreamHealthMonitor — _check: no-ops');

  await test('_check no-ops when qoeCollector absent', () => {
    const dispatcher = makeDispatcher();
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: null });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  await test('_check no-ops for non-producer streams', () => {
    const dispatcher = makeDispatcher();
    const qoe = makeQoe([{ role: 'consumer', roomId: 'arn:test', bitrate: 500_000, kind: 'video', fps: 30 }]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  await test('_check no-ops when producer has no roomId', () => {
    const dispatcher = makeDispatcher();
    const qoe = makeQoe([{ role: 'producer', roomId: null, bitrate: 500_000, kind: 'video', fps: 30 }]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  console.log('\nStreamHealthMonitor — _check: bitrate degradation');

  await test('emits stream.health.degraded on bitrate drop >= 30%', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ bitrate: 1_000_000 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });

    // Establish baseline
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0, 'no event on first check');

    // Drop bitrate by 40%
    producer.bitrate = 600_000;
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);
    assert.strictEqual(dispatcher.emitted[0].type, 'stream.health.degraded');
    assert.ok(dispatcher.emitted[0].payload.reasons.some(r => r.startsWith('bitrate_drop_')));
  });

  await test('does not re-emit degraded if already degraded', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ bitrate: 600_000 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });

    // Set up baseline > current bitrate by manually seeding state
    m._state.set('arn:test', { degraded: false, reasons: [], baselineBitrate: 1_000_000 });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);

    m._check(); // still degraded
    assert.strictEqual(dispatcher.emitted.length, 1, 'should not re-emit while already degraded');
  });

  await test('emits stream.health.recovered when bitrate restores', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ bitrate: 600_000 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });

    m._state.set('arn:test', { degraded: false, reasons: [], baselineBitrate: 1_000_000 });
    m._check(); // → degraded
    assert.strictEqual(dispatcher.emitted[0].type, 'stream.health.degraded');

    producer.bitrate = 1_000_000; // restore
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 2);
    assert.strictEqual(dispatcher.emitted[1].type, 'stream.health.recovered');
  });

  console.log('\nStreamHealthMonitor — _check: FPS and keyframe thresholds');

  await test('emits degraded for low FPS', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ bitrate: 1_000_000, fps: 10 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);
    assert.ok(dispatcher.emitted[0].payload.reasons.some(r => r.startsWith('low_fps_')));
  });

  await test('emits degraded for keyframe gap exceeding threshold', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ bitrate: 1_000_000, keyframeIntervalSec: 6 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);
    assert.ok(dispatcher.emitted[0].payload.reasons.some(r => r.startsWith('keyframe_gap_')));
  });

  await test('removes state for channels no longer active', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ roomId: 'arn:gone', bitrate: 1_000_000 });
    const qoe = makeQoe([producer]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.ok(m._state.has('arn:gone'));

    qoe.getStreamStats = () => []; // channel gone
    m._check();
    assert.ok(!m._state.has('arn:gone'), 'state should be cleaned up');
  });

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
