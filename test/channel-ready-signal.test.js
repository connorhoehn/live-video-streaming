/**
 * Channel-ready signal: per-arn structured log + sfu_channel_ready gauge.
 *
 * Verifies the SFU disambiguation primitive that lets gateway e2e failures
 * name which class fired (announce-race vs ARN mismatch vs capacity drift
 * vs stale-presence vs join-while-empty) instead of all looking the same
 * (a generic pixel-variance timeout).
 *
 * Contract under test (src/observability/metrics.js + src/managers/
 * TransportManager.js):
 *   - First WHIP publisher DTLS-connected for an arn flips
 *     sfu_channel_ready{arn_hash}=1 and emits a structured log with
 *     event=channel-ready-for-join.
 *   - Subsequent publishers on the same arn are no-ops (idempotent).
 *   - Consumer (WHEP) transports never fire the signal.
 *   - Producer transports with no arn (legacy/test callers) never fire.
 *   - clearChannelReady() resets the gauge to 0 and re-arms the next
 *     mark for arn-recycling.
 *
 * Run with: node test/channel-ready-signal.test.js
 */

'use strict';

const assert = require('assert');

const metrics = require('../src/observability/metrics');
const { _attachWebRtcMetrics } = require('../src/managers/TransportManager');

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

// Mock that mirrors mediasoup's WebRtcTransport surface we depend on.
function makeMockTransport() {
  const listeners = new Map();
  const observerListeners = new Map();
  return {
    id: `t-${Math.random().toString(36).slice(2, 9)}`,
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(handler);
    },
    observer: {
      once(event, handler) {
        let set = observerListeners.get(event);
        if (!set) { set = new Set(); observerListeners.set(event, set); }
        set.add(handler);
      },
    },
    _fire(event, state) {
      const set = listeners.get(event);
      if (set) for (const h of set) h(state);
    },
  };
}

// ── markChannelReady / clearChannelReady (pure metrics-module surface) ───

async function testMarkChannelReadyIsIdempotent() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    assert.strictEqual(metrics.markChannelReady(arn), true,  'first call returns true');
    assert.strictEqual(metrics.markChannelReady(arn), false, 'second call returns false');
    assert.strictEqual(metrics.markChannelReady(arn), false, 'third call returns false');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

async function testClearReArmsTheMark() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  assert.strictEqual(metrics.markChannelReady(arn), true);
  metrics.clearChannelReady(arn);
  assert.strictEqual(metrics.markChannelReady(arn), true,
    'after clear, mark fires again for the recycled arn');
  metrics.clearChannelReady(arn);
}

async function testFalsyArnIsNoOp() {
  assert.strictEqual(metrics.markChannelReady(null), false);
  assert.strictEqual(metrics.markChannelReady(undefined), false);
  assert.strictEqual(metrics.markChannelReady(''), false);
  // Clear with falsy values must not throw.
  metrics.clearChannelReady(null);
  metrics.clearChannelReady(undefined);
  metrics.clearChannelReady('');
}

async function testGaugeReachesPromRegistry() {
  // Registry snapshot — verifies the metric is actually registered with
  // the right name + label set, not just that our wrapper returned. Uses
  // the metrics module's own Registry (not the prom-client global),
  // because metrics.js constructs its own to keep label defaults scoped.
  if (!metrics.register || typeof metrics.register.getMetricsAsJSON !== 'function') {
    console.log('  (metrics.register absent — prom-client likely not installed; skipping)');
    return;
  }
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    metrics.markChannelReady(arn);
    const snapshot = await metrics.register.getMetricsAsJSON();
    const entry = snapshot.find((m) => m.name === 'sfu_channel_ready');
    assert.ok(entry, 'sfu_channel_ready gauge should be registered');
    assert.strictEqual(entry.type, 'gauge', 'metric type should be gauge');
    // The arn label is hashed, so we can't match on the raw arn — but we
    // can confirm at least one sample with value=1 exists after our mark.
    const sample = (entry.values || []).find((v) => v.value === 1);
    assert.ok(sample, 'at least one sample with value=1 after markChannelReady');
    assert.ok(sample.labels && sample.labels.arn_hash, 'sample carries arn_hash label');
    assert.ok(sample.labels.node_id, 'sample carries node_id label');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

// ── _attachWebRtcMetrics integration (DTLS state-change handler) ─────────

async function testProducerDtlsConnectedFiresMark() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    const t = makeMockTransport();
    _attachWebRtcMetrics(t, { arn, type: 'producer' });
    // Pre-fire: nothing marked.
    assert.strictEqual(metrics.markChannelReady(arn), true,
      'mark would fire if not already set — confirms baseline');
    metrics.clearChannelReady(arn);

    // Re-attach a fresh transport, fire DTLS-connected via the handler.
    const t2 = makeMockTransport();
    _attachWebRtcMetrics(t2, { arn, type: 'producer' });
    t2._fire('dtlsstatechange', 'connected');

    // After the handler ran, the arn is marked — a subsequent direct mark
    // returns false.
    assert.strictEqual(metrics.markChannelReady(arn), false,
      'producer DTLS-connected should have set the channel-ready flag');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

async function testConsumerDtlsConnectedDoesNotFireMark() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    const t = makeMockTransport();
    _attachWebRtcMetrics(t, { arn, type: 'consumer' });
    t._fire('dtlsstatechange', 'connected');
    assert.strictEqual(metrics.markChannelReady(arn), true,
      'consumer DTLS-connected must NOT set the flag — only producer transports do');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

async function testProducerWithNoArnDoesNotFireMark() {
  // Backward-compat: legacy callers that pass no ctx (the original
  // _attachWebRtcMetrics single-arg signature) must remain silent.
  const t = makeMockTransport();
  _attachWebRtcMetrics(t); // no ctx
  t._fire('dtlsstatechange', 'connected');
  // No arn was attributed — no way to assert "nothing fired" globally.
  // What we can assert: another arn used in a fresh test is still markable.
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    assert.strictEqual(metrics.markChannelReady(arn), true);
  } finally {
    metrics.clearChannelReady(arn);
  }
}

async function testConcurrentProducersFireMarkOnlyOnce() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    const t1 = makeMockTransport();
    const t2 = makeMockTransport();
    const t3 = makeMockTransport();
    _attachWebRtcMetrics(t1, { arn, type: 'producer' });
    _attachWebRtcMetrics(t2, { arn, type: 'producer' });
    _attachWebRtcMetrics(t3, { arn, type: 'producer' });
    t1._fire('dtlsstatechange', 'connected');
    t2._fire('dtlsstatechange', 'connected');
    t3._fire('dtlsstatechange', 'connected');
    // After 3 concurrent producers, the flag is set exactly once — a
    // direct mark returns false (the metrics module owns idempotency).
    assert.strictEqual(metrics.markChannelReady(arn), false,
      '3 concurrent publishers must set the flag exactly once');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

async function testFailedDtlsDoesNotFireMark() {
  const arn = `arn:test:${Math.random().toString(36).slice(2, 8)}`;
  try {
    const t = makeMockTransport();
    _attachWebRtcMetrics(t, { arn, type: 'producer' });
    t._fire('dtlsstatechange', 'failed');
    assert.strictEqual(metrics.markChannelReady(arn), true,
      'failed DTLS must NOT set the channel-ready flag');
  } finally {
    metrics.clearChannelReady(arn);
  }
}

(async () => {
  const results = [
    await runTest('markChannelReady is idempotent (true once, false thereafter)', testMarkChannelReadyIsIdempotent),
    await runTest('clearChannelReady re-arms the mark for arn recycling',          testClearReArmsTheMark),
    await runTest('falsy arn is a no-op (no throw, no mark)',                       testFalsyArnIsNoOp),
    await runTest('sfu_channel_ready gauge reaches the prom registry',              testGaugeReachesPromRegistry),
    await runTest('producer transport DTLS=connected fires the mark',               testProducerDtlsConnectedFiresMark),
    await runTest('consumer transport DTLS=connected does NOT fire the mark',       testConsumerDtlsConnectedDoesNotFireMark),
    await runTest('producer transport with no ctx.arn does NOT fire the mark',      testProducerWithNoArnDoesNotFireMark),
    await runTest('3 concurrent producers fire the mark exactly once',              testConcurrentProducersFireMarkOnlyOnce),
    await runTest('producer transport DTLS=failed does NOT fire the mark',          testFailedDtlsDoesNotFireMark),
  ];
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
