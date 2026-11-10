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

function makeProducer({ id = 'prod-1', roomId = 'arn:test', bitrate = 1_000_000, kind = 'video', packetCount = 0, packetsLost = 0 } = {}) {
  return { id, role: 'producer', roomId, bitrate, kind, packetCount, packetsLost };
}

function makeSessions() {
  const changes = [];
  return { recordHealthChange: (arn, change) => { changes.push({ arn, ...change }); }, changes };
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
    const qoe = makeQoe([{ role: 'consumer', roomId: 'arn:test', bitrate: 500_000, kind: 'video' }]);
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: qoe });
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  await test('_check no-ops when producer has no roomId', () => {
    const dispatcher = makeDispatcher();
    const qoe = makeQoe([{ role: 'producer', roomId: null, bitrate: 500_000, kind: 'video' }]);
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

  console.log('\nStreamHealthMonitor — _check: packet loss');

  await test('emits degraded when packet loss over the interval reaches the threshold', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ packetCount: 1000, packetsLost: 0 });
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]) });
    m._check(); // first sample: no interval yet
    assert.strictEqual(dispatcher.emitted.length, 0);
    producer.packetCount += 900; // 900 received + 100 lost = 10% loss
    producer.packetsLost += 100;
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);
    assert.deepStrictEqual(dispatcher.emitted[0].payload.reasons, ['packet_loss_10pct']);
  });

  await test('cumulative loss from before the interval does not count', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ packetCount: 1000, packetsLost: 500 });
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]) });
    m._check();
    producer.packetCount += 1000; // no new loss
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  await test('loss over too few packets is ignored', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ kind: 'audio', packetCount: 10, packetsLost: 0 });
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]) });
    m._check();
    producer.packetCount += 20;
    producer.packetsLost += 10; // 33% of 30 packets
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
  });

  await test('recovers once the loss stops', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer({ packetCount: 1000 });
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]) });
    m._check();
    producer.packetCount += 800; producer.packetsLost += 200;
    m._check();
    producer.packetCount += 1000;
    m._check();
    assert.deepStrictEqual(dispatcher.emitted.map((e) => e.type), ['stream.health.degraded', 'stream.health.recovered']);
  });

  console.log('\nStreamHealthMonitor — nothing frame-based');

  await test('frame fields on a sample never trip a check, and the payload reports no fps or keyframe gap', () => {
    const dispatcher = makeDispatcher();
    const producer = { ...makeProducer(), fps: 2, framesPerSecond: 2, keyframeIntervalSec: 30, keyframeIntervalSeconds: 30 };
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]) });
    m._check();
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 0);
    assert.strictEqual('minFps' in m.thresholds, false);
    assert.strictEqual('maxKeyframeGapSec' in m.thresholds, false);

    producer.bitrate = 100_000;
    m._check();
    const { payload } = dispatcher.emitted[0];
    assert.strictEqual(payload.fps, null);
    assert.strictEqual(payload.keyframeGapSec, null);
  });

  console.log('\nStreamHealthMonitor — stream session history');

  await test('each transition is recorded on the stream session', () => {
    const sessions = makeSessions();
    const producer = makeProducer({ bitrate: 1_000_000 });
    const m = new StreamHealthMonitor({ webhookDispatcher: makeDispatcher(), qoeCollector: makeQoe([producer]), streamSessions: sessions });
    m._check();
    producer.bitrate = 500_000;
    m._check();
    m._check(); // still degraded: no new entry
    producer.bitrate = 1_000_000;
    m._check();
    assert.deepStrictEqual(sessions.changes.map((c) => [c.arn, c.state]), [['arn:test', 'degraded'], ['arn:test', 'recovered']]);
    assert.deepStrictEqual(sessions.changes[0].reasons, ['bitrate_drop_50pct']);
    assert.strictEqual(sessions.changes[0].bitrateBps, 500_000);
  });

  await test('a failing session recorder does not stop the webhook', () => {
    const dispatcher = makeDispatcher();
    const producer = makeProducer();
    const streamSessions = { recordHealthChange() { throw new Error('boom'); } };
    const m = new StreamHealthMonitor({ webhookDispatcher: dispatcher, qoeCollector: makeQoe([producer]), streamSessions });
    m._check();
    producer.bitrate = 100_000;
    m._check();
    assert.strictEqual(dispatcher.emitted.length, 1);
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
