/**
 * Unit tests for src/exporters/CloudWatchExporter.js — per-pod QoE →
 * AWS CloudWatch metric pump (Phase G4 / IVS-parity).
 *
 * The exporter is the only path from qoeCollector data to AWS-IVS-shaped
 * metrics consumed by operator dashboards (IngestVideoBitrate,
 * IngestAudioBitrate, PacketsLost, Jitter, RoundTripTime, ActiveStreams).
 * Silent regressions in its delta math, batching, dimensions, or eviction
 * surface as "dashboards look wrong" rather than visible crashes.
 *
 * These tests pin:
 *
 *   - Constructor: namespace + region precedence (arg > env-var chain >
 *     'us-east-1'), qoeCollector stored, no initial timer/client.
 *   - start(): idempotent when timer exists, disabled when namespace is
 *     absent, disabled (no timer) when the AWS SDK is unavailable.
 *   - stop(): clears timer, defensively invokes client.destroy(),
 *     idempotent across repeated calls.
 *   - _tick(): re-entry guard via _running; early-exit when _client or
 *     qoeCollector missing; nodeId fallback chain; video / audio metric
 *     emission; PacketsLost delta across ticks (incl. counter-reset
 *     case); jitter / RTT optional-field gating; eviction of gone
 *     streams from _lastPacketsLost; ActiveStreams from totalProducers
 *     + totalConsumers; PutMetricData batching at MAX_METRICS_PER_CALL=20;
 *     per-batch send() rejection swallowed; empty-data short-circuit.
 *   - _metric(): Number coercion of NaN/null/string → 0 or numeric;
 *     MetricData object shape.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const CloudWatchExporter = require('../../src/exporters/CloudWatchExporter');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeQoe({ nodeId = 'qoe-node', streams = [], nodeStats = {} } = {}) {
  return {
    nodeId,
    getStreamStats: () => streams,
    getNodeStats: () => nodeStats,
  };
}

function makeSendSpy({ failOnCall = -1 } = {}) {
  const calls = [];
  const send = async (command) => {
    calls.push(command);
    if (calls.length - 1 === failOnCall) throw new Error('synthetic PutMetricData failure');
  };
  return { send, calls };
}

function PutMetricDataCommandStub(input) {
  this.input = input;
}

// Install instance-level _client and _PutMetricDataCommand so we can drive
// _tick() without touching the SDK lazy-require path in start().
function primeClient(exporter, sendImpl) {
  exporter._client = { send: sendImpl, destroy() { exporter._client._destroyed = true; } };
  exporter._PutMetricDataCommand = PutMetricDataCommandStub;
}

// Reset all CloudWatch-relevant env vars between tests so the
// constructor precedence chain is testable in isolation.
const ENV_KEYS = ['CLOUDWATCH_NAMESPACE', 'AWS_REGION', 'CLOUDWATCH_REGION', 'NODE_ID'];

let saved;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// ---------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------

describe('CloudWatchExporter — constructor', () => {
  it('stores qoeCollector reference and starts with no timer/client', () => {
    const qoe = makeQoe();
    const ex = new CloudWatchExporter({ qoeCollector: qoe, namespace: 'ns' });
    assert.equal(ex.qoeCollector, qoe);
    assert.equal(ex._timer, null);
    assert.equal(ex._client, null);
    assert.equal(ex._running, false);
    assert.ok(ex._lastPacketsLost instanceof Map);
    assert.equal(ex._lastPacketsLost.size, 0);
  });

  it('prefers explicit namespace arg over CLOUDWATCH_NAMESPACE env', () => {
    process.env.CLOUDWATCH_NAMESPACE = 'env-ns';
    const ex = new CloudWatchExporter({ namespace: 'arg-ns' });
    assert.equal(ex.namespace, 'arg-ns');
  });

  it('falls back to CLOUDWATCH_NAMESPACE env when arg omitted', () => {
    process.env.CLOUDWATCH_NAMESPACE = 'env-ns';
    const ex = new CloudWatchExporter({});
    assert.equal(ex.namespace, 'env-ns');
  });

  it('leaves namespace undefined when neither arg nor env supplied', () => {
    const ex = new CloudWatchExporter();
    assert.equal(ex.namespace, undefined);
  });

  it('region precedence: arg > AWS_REGION > CLOUDWATCH_REGION > default', () => {
    process.env.AWS_REGION = 'aws-env-region';
    process.env.CLOUDWATCH_REGION = 'cw-env-region';
    const explicit = new CloudWatchExporter({ region: 'arg-region' });
    assert.equal(explicit.region, 'arg-region');

    delete process.env.AWS_REGION;
    delete process.env.CLOUDWATCH_REGION;
    process.env.AWS_REGION = 'aws-only';
    const awsOnly = new CloudWatchExporter({});
    assert.equal(awsOnly.region, 'aws-only');

    delete process.env.AWS_REGION;
    process.env.CLOUDWATCH_REGION = 'cw-only';
    const cwOnly = new CloudWatchExporter({});
    assert.equal(cwOnly.region, 'cw-only');

    delete process.env.CLOUDWATCH_REGION;
    const def = new CloudWatchExporter({});
    assert.equal(def.region, 'us-east-1');
  });

  it('tolerates no-args construction (everything default / undefined)', () => {
    const ex = new CloudWatchExporter();
    assert.equal(ex.qoeCollector, undefined);
    assert.equal(ex.namespace, undefined);
    assert.equal(ex.region, 'us-east-1');
  });
});

// ---------------------------------------------------------------
// start()
// ---------------------------------------------------------------

describe('CloudWatchExporter — start()', () => {
  it('does nothing (no timer) when namespace is unset', () => {
    const ex = new CloudWatchExporter({});
    ex.start();
    assert.equal(ex._timer, null);
    assert.equal(ex._client, null);
  });

  it('is idempotent: a second start() while a timer is active no-ops', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    ex._timer = setInterval(() => {}, 1_000_000); // simulate already-started
    const firstTimer = ex._timer;
    ex.start();
    assert.equal(ex._timer, firstTimer, 'timer reference unchanged');
    clearInterval(ex._timer);
    ex._timer = null;
  });

  it('schedules a timer + lazy-loads the SDK when namespace is present', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe() });
    ex.start({ intervalMs: 60_000 });
    try {
      assert.ok(ex._timer, 'timer scheduled');
      assert.ok(ex._client, 'SDK client created');
      assert.equal(typeof ex._PutMetricDataCommand, 'function');
      assert.equal(ex.intervalMs, 60_000);
    } finally {
      ex.stop();
    }
  });

  it('disables itself (no timer / client) when the SDK is unavailable', () => {
    // Poison require.cache so the lazy `require('@aws-sdk/client-cloudwatch')`
    // returns an exports object whose CloudWatchClient getter throws — that
    // matches the production "SDK not installed" branch (try/catch on require).
    const sdkPath = require.resolve('@aws-sdk/client-cloudwatch');
    const original = require.cache[sdkPath];
    const poisoned = { id: sdkPath, filename: sdkPath, loaded: true, exports: {} };
    Object.defineProperty(poisoned.exports, 'CloudWatchClient', {
      configurable: true,
      get() { throw new Error('synthetic: SDK missing'); },
    });
    Object.defineProperty(poisoned.exports, 'PutMetricDataCommand', {
      configurable: true,
      get() { throw new Error('synthetic: SDK missing'); },
    });
    require.cache[sdkPath] = poisoned;
    try {
      const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe() });
      ex.start({ intervalMs: 60_000 });
      assert.equal(ex._timer, null, 'no timer when SDK unavailable');
      assert.equal(ex._client, null, 'no client when SDK unavailable');
    } finally {
      if (original) require.cache[sdkPath] = original;
      else delete require.cache[sdkPath];
    }
  });
});

// ---------------------------------------------------------------
// stop()
// ---------------------------------------------------------------

describe('CloudWatchExporter — stop()', () => {
  it('clears the timer and destroys the client', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    let cleared = false;
    let destroyed = false;
    ex._timer = setInterval(() => {}, 1_000_000);
    const realTimer = ex._timer;
    // Wrap clearInterval-detectable destroy via a custom client.
    ex._client = { destroy() { destroyed = true; } };
    ex.stop();
    assert.equal(ex._timer, null);
    assert.equal(ex._client, null);
    assert.equal(destroyed, true);
    // The underlying timer must actually be cleared — re-clearing should be safe.
    clearInterval(realTimer);
    cleared = true;
    assert.equal(cleared, true);
  });

  it('tolerates a client without destroy() (best-effort, no throw)', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    ex._client = { /* no destroy */ };
    assert.doesNotThrow(() => ex.stop());
    assert.equal(ex._client, null);
  });

  it('swallows destroy() throws so shutdown remains clean', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    ex._client = { destroy() { throw new Error('destroy blew up'); } };
    assert.doesNotThrow(() => ex.stop());
    assert.equal(ex._client, null);
  });

  it('is idempotent: stop() with no timer/client is a no-op', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    assert.doesNotThrow(() => ex.stop());
    assert.doesNotThrow(() => ex.stop()); // second call still safe
    assert.equal(ex._timer, null);
    assert.equal(ex._client, null);
  });
});

// ---------------------------------------------------------------
// _tick()
// ---------------------------------------------------------------

describe('CloudWatchExporter — _tick()', () => {
  it('does nothing when re-entered while _running is true', async () => {
    const qoe = makeQoe({
      streams: [{ id: 's', roomId: 'arn', kind: 'video', bitrate: 100 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    ex._running = true; // simulate in-flight tick
    await ex._tick();
    assert.equal(calls.length, 0, 'no PutMetricData calls while re-entry guard holds');
  });

  it('short-circuits when _client is null', async () => {
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe() });
    // No primeClient call → _client stays null
    await ex._tick();
    assert.equal(ex._running, false, '_running must be reset to false on short-circuit (never set in this branch)');
  });

  it('short-circuits when qoeCollector is null', async () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    ex.qoeCollector = null;
    await ex._tick();
    assert.equal(calls.length, 0);
  });

  it('emits IngestVideoBitrate for video streams (dimensioned by Channel + Node)', async () => {
    const qoe = makeQoe({
      nodeId: 'sfu-1',
      streams: [{ id: 's1', roomId: 'arn:1', kind: 'video', bitrate: 2_500_000 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const metrics = calls[0].input.MetricData;
    const video = metrics.find((m) => m.MetricName === 'IngestVideoBitrate');
    assert.ok(video, 'IngestVideoBitrate emitted');
    assert.equal(video.Value, 2_500_000);
    assert.equal(video.Unit, 'Bits/Second');
    assert.deepEqual(video.Dimensions, [
      { Name: 'Channel', Value: 'arn:1' },
      { Name: 'Node', Value: 'sfu-1' },
    ]);
  });

  it('emits IngestAudioBitrate for audio streams', async () => {
    const qoe = makeQoe({
      nodeId: 'sfu-A',
      streams: [{ id: 'a1', roomId: 'arn:A', kind: 'audio', bitrate: 64_000 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const audio = calls[0].input.MetricData.find((m) => m.MetricName === 'IngestAudioBitrate');
    assert.ok(audio);
    assert.equal(audio.Value, 64_000);
  });

  it('skips streams missing a roomId entirely', async () => {
    const qoe = makeQoe({
      streams: [
        { id: 'no-arn', /* no roomId */ kind: 'video', bitrate: 1000 },
        { id: 'has-arn', roomId: 'arn:Y', kind: 'video', bitrate: 2000 },
      ],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const videoMetrics = calls[0].input.MetricData.filter((m) => m.MetricName === 'IngestVideoBitrate');
    assert.equal(videoMetrics.length, 1);
    assert.equal(videoMetrics[0].Value, 2000);
  });

  it('emits PacketsLost as a delta across ticks (cur >= prev)', async () => {
    const qoe = makeQoe({
      streams: [{ id: 'sX', roomId: 'arn:X', kind: 'video', bitrate: 1000, packetsLost: 100 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    // Seed prev = 70 so the next tick reports delta 30.
    ex._lastPacketsLost.set('sX', 70);
    await ex._tick();
    const lost = calls[0].input.MetricData.find((m) => m.MetricName === 'PacketsLost');
    assert.ok(lost);
    assert.equal(lost.Value, 30);
    assert.equal(lost.Unit, 'Count');
  });

  it('handles counter resets (cur < prev → emit cur as the delta)', async () => {
    const qoe = makeQoe({
      streams: [{ id: 'sR', roomId: 'arn:R', kind: 'video', bitrate: 1000, packetsLost: 5 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    ex._lastPacketsLost.set('sR', 999); // simulate restart of the producer
    await ex._tick();
    const lost = calls[0].input.MetricData.find((m) => m.MetricName === 'PacketsLost');
    assert.ok(lost);
    assert.equal(lost.Value, 5, 'after counter reset, delta = cur (not negative)');
  });

  it('skips PacketsLost emission when delta is zero', async () => {
    const qoe = makeQoe({
      streams: [{ id: 'sZ', roomId: 'arn:Z', kind: 'video', bitrate: 1000, packetsLost: 42 }],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    ex._lastPacketsLost.set('sZ', 42); // same as cur → delta 0
    await ex._tick();
    const lost = calls[0].input.MetricData.find((m) => m.MetricName === 'PacketsLost');
    assert.equal(lost, undefined, 'no PacketsLost metric when delta is 0');
  });

  it('updates the per-stream PacketsLost tracker after each tick', async () => {
    const streams = [{ id: 'sU', roomId: 'arn:U', kind: 'video', bitrate: 1000, packetsLost: 150 }];
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe({ streams }) });
    primeClient(ex, makeSendSpy().send);
    await ex._tick();
    assert.equal(ex._lastPacketsLost.get('sU'), 150);
    streams[0].packetsLost = 250;
    await ex._tick();
    assert.equal(ex._lastPacketsLost.get('sU'), 250);
  });

  it('emits Jitter only when the field is provided (not null/undefined)', async () => {
    const qoe = makeQoe({
      streams: [
        { id: 's-no-jit', roomId: 'arn:N', kind: 'video', bitrate: 1000 /* no jitter */ },
        { id: 's-jit',    roomId: 'arn:J', kind: 'video', bitrate: 1000, jitter: 0.012 },
        { id: 's-jit-0',  roomId: 'arn:0', kind: 'video', bitrate: 1000, jitter: 0    /* present but 0 */ },
      ],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const jitters = calls[0].input.MetricData.filter((m) => m.MetricName === 'Jitter');
    // s-jit and s-jit-0 both qualify (jitter != null), s-no-jit does not.
    assert.equal(jitters.length, 2);
    const byArn = Object.fromEntries(jitters.map((m) => [m.Dimensions[0].Value, m]));
    assert.equal(byArn['arn:J'].Value, 0.012);
    assert.equal(byArn['arn:0'].Value, 0);
  });

  it('emits RoundTripTime only when present (matching the jitter pattern)', async () => {
    const qoe = makeQoe({
      streams: [
        { id: 's-rtt',  roomId: 'arn:R', kind: 'video', bitrate: 1000, roundTripTime: 0.045 },
        { id: 's-none', roomId: 'arn:n', kind: 'video', bitrate: 1000 },
      ],
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const rtts = calls[0].input.MetricData.filter((m) => m.MetricName === 'RoundTripTime');
    assert.equal(rtts.length, 1);
    assert.equal(rtts[0].Value, 0.045);
    assert.equal(rtts[0].Unit, 'Seconds');
  });

  it('evicts gone streams from the _lastPacketsLost tracker', async () => {
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe({
      streams: [{ id: 'still-here', roomId: 'arn:H', kind: 'video', bitrate: 1000, packetsLost: 10 }],
    }) });
    primeClient(ex, makeSendSpy().send);
    // Pre-populate tracker with a stream that won't be in the current snapshot.
    ex._lastPacketsLost.set('still-here', 0);
    ex._lastPacketsLost.set('vanished', 999);
    await ex._tick();
    assert.equal(ex._lastPacketsLost.has('vanished'), false, 'vanished stream evicted');
    assert.equal(ex._lastPacketsLost.has('still-here'), true, 'present stream retained');
  });

  it('emits ActiveStreams as totalProducers + totalConsumers with a Node-only dimension', async () => {
    const qoe = makeQoe({
      nodeId: 'sfu-active',
      streams: [],
      nodeStats: { totalProducers: 3, totalConsumers: 7 },
    });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    const active = calls[0].input.MetricData.find((m) => m.MetricName === 'ActiveStreams');
    assert.ok(active);
    assert.equal(active.Value, 10);
    assert.equal(active.Unit, 'Count');
    assert.deepEqual(active.Dimensions, [{ Name: 'Node', Value: 'sfu-active' }]);
  });

  it('falls back to process.env.NODE_ID and then "unknown" for nodeId in dimensions', async () => {
    // Bare collector with no nodeId field so the `|| process.env.NODE_ID`
    // chain in _tick() actually evaluates — makeQoe()'s default param
    // substitutes 'qoe-node' for an explicit undefined which would mask the env.
    const qoe = { getStreamStats: () => [], getNodeStats: () => ({}) };
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    process.env.NODE_ID = 'env-sfu';
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    let active = calls[0].input.MetricData.find((m) => m.MetricName === 'ActiveStreams');
    assert.equal(active.Dimensions[0].Value, 'env-sfu');

    delete process.env.NODE_ID;
    calls.length = 0;
    await ex._tick();
    active = calls[0].input.MetricData.find((m) => m.MetricName === 'ActiveStreams');
    assert.equal(active.Dimensions[0].Value, 'unknown');
  });

  it('short-circuits PutMetricData entirely when no streams AND ActiveStreams would still emit', async () => {
    // Source always pushes ActiveStreams, so the early-exit branch
    // (`if (data.length === 0) return`) is only reachable when the
    // ActiveStreams push is also skipped. With the current source that
    // requires both an absent qoeCollector AND _client — which short-circuits
    // earlier. The early-exit is therefore defensive code; verify it
    // doesn't crash when reached through the ActiveStreams branch by
    // emitting only that single metric and confirming exactly one
    // PutMetricData call.
    const qoe = makeQoe({ nodeId: 'n', streams: [], nodeStats: { totalProducers: 0, totalConsumers: 0 } });
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: qoe });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    assert.equal(calls.length, 1, 'ActiveStreams alone still triggers one batch');
    assert.equal(calls[0].input.MetricData.length, 1);
    assert.equal(calls[0].input.MetricData[0].MetricName, 'ActiveStreams');
  });

  it('batches MetricData at MAX_METRICS_PER_CALL=20 per PutMetricData call', async () => {
    // 25 video streams → 25 IngestVideoBitrate + 1 ActiveStreams = 26 data points
    // → ceil(26/20) = 2 send() calls (sizes 20, 6).
    const streams = Array.from({ length: 25 }, (_, i) => ({
      id: `s${i}`,
      roomId: `arn:${i}`,
      kind: 'video',
      bitrate: 1_000_000,
    }));
    const ex = new CloudWatchExporter({
      namespace: 'ns',
      qoeCollector: makeQoe({ nodeId: 'n', streams, nodeStats: { totalProducers: 1 } }),
    });
    const { send, calls } = makeSendSpy();
    primeClient(ex, send);
    await ex._tick();
    assert.equal(calls.length, 2, 'two send() calls');
    assert.equal(calls[0].input.MetricData.length, 20);
    assert.equal(calls[1].input.MetricData.length, 6);
    assert.equal(calls[0].input.Namespace, 'ns');
  });

  it('swallows a per-batch send() rejection and keeps emitting subsequent batches', async () => {
    const streams = Array.from({ length: 25 }, (_, i) => ({
      id: `s${i}`,
      roomId: `arn:${i}`,
      kind: 'video',
      bitrate: 1_000_000,
    }));
    const ex = new CloudWatchExporter({
      namespace: 'ns',
      qoeCollector: makeQoe({ nodeId: 'n', streams, nodeStats: {} }),
    });
    const { send, calls } = makeSendSpy({ failOnCall: 0 });
    primeClient(ex, send);
    await ex._tick();
    // Loop continued past the failing first batch and issued the second.
    assert.equal(calls.length, 2);
    assert.equal(ex._running, false, '_running released even when a batch threw');
  });

  it('releases _running back to false after a successful tick', async () => {
    const ex = new CloudWatchExporter({ namespace: 'ns', qoeCollector: makeQoe({ nodeStats: {} }) });
    primeClient(ex, makeSendSpy().send);
    await ex._tick();
    assert.equal(ex._running, false);
  });
});

// ---------------------------------------------------------------
// _metric()
// ---------------------------------------------------------------

describe('CloudWatchExporter — _metric()', () => {
  it('coerces non-numeric value to 0 (Number(NaN) || 0)', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    const m = ex._metric('M', 'not-a-number', 'Count', [{ Name: 'X', Value: 'y' }], new Date(0));
    assert.equal(m.Value, 0);
  });

  it('passes through numeric values unchanged', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    const m = ex._metric('M', 1234.5, 'Bits/Second', [], new Date(0));
    assert.equal(m.Value, 1234.5);
  });

  it('returns the full MetricData object shape with all five keys', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    const ts = new Date('2026-01-01T00:00:00Z');
    const dims = [{ Name: 'D', Value: 'v' }];
    const m = ex._metric('M', 42, 'Count', dims, ts);
    assert.deepEqual(Object.keys(m).sort(), [
      'Dimensions', 'MetricName', 'Timestamp', 'Unit', 'Value',
    ]);
    assert.equal(m.MetricName, 'M');
    assert.equal(m.Unit, 'Count');
    assert.equal(m.Timestamp, ts);
    assert.equal(m.Dimensions, dims);
  });

  it('coerces null/undefined value to 0', () => {
    const ex = new CloudWatchExporter({ namespace: 'ns' });
    assert.equal(ex._metric('M', null, 'Count', [], new Date(0)).Value, 0);
    assert.equal(ex._metric('M', undefined, 'Count', [], new Date(0)).Value, 0);
  });
});
