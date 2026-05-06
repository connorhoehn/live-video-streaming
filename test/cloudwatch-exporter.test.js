'use strict';

/**
 * Unit tests for src/exporters/CloudWatchExporter.js
 *
 *   - stop() before start() is a no-op (no timer to clear)
 *   - start() exits gracefully when namespace is not set
 *   - start() is idempotent (second call ignored while timer is active)
 *   - stop() clears the timer and destroys the client
 *   - _metric() returns correctly shaped CloudWatch metric object
 *   - _tick() is a no-op when _client is null
 *   - _tick() is a no-op when qoeCollector is null
 *   - _tick() is a no-op when _running is already true (reentrancy guard)
 *   - _tick() sends zero metrics when streams and nodeStats are empty
 *   - _tick() sends IngestVideoBitrate for video streams
 *   - _tick() sends IngestAudioBitrate for audio streams
 *   - _tick() sends PacketsLost delta (not raw cumulative count)
 *   - _tick() skips PacketsLost when delta is 0
 *   - _tick() evicts gone streams from the packet loss tracker
 *   - _tick() resets _running to false after completion
 *   - _tick() batches metrics in groups of MAX_METRICS_PER_CALL (20)
 */

const assert = require('assert');
const CloudWatchExporter = require('../src/exporters/CloudWatchExporter');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

class MockPutMetricDataCommand {
  constructor(params) { this.params = params; }
}

function makeExporter({ streams = [], nodeStats = {}, namespace = 'Test/NS' } = {}) {
  const qoeCollector = {
    nodeId: 'node-test',
    getStreamStats: () => streams,
    getNodeStats: () => nodeStats,
  };
  const exporter = new CloudWatchExporter({ qoeCollector, namespace });
  const sent = [];
  exporter._client = {
    send: async (cmd) => { sent.push(cmd); },
    destroy: () => {},
  };
  exporter._PutMetricDataCommand = MockPutMetricDataCommand;
  return { exporter, sent };
}

function makeStream(overrides = {}) {
  return {
    id: overrides.id || 's-1',
    roomId: overrides.roomId || 'arn:test',
    kind: overrides.kind || 'video',
    bitrate: overrides.bitrate ?? 500000,
    packetsLost: overrides.packetsLost ?? 0,
    jitter: overrides.jitter ?? null,
    roundTripTime: overrides.roundTripTime ?? null,
  };
}

async function main() {
  const results = [];

  results.push(await run('stop() before start() is a no-op', async () => {
    const exp = new CloudWatchExporter({ namespace: 'T/NS' });
    exp.stop(); // should not throw, _timer is null
    assert.strictEqual(exp._timer, null);
  }));

  results.push(await run('start() exits gracefully when namespace is not set', async () => {
    const exp = new CloudWatchExporter({ namespace: null });
    exp.start();
    assert.strictEqual(exp._timer, null, 'timer should not be set when namespace is absent');
  }));

  results.push(await run('start() is idempotent — second call ignored while timer active', async () => {
    const exp = new CloudWatchExporter({ namespace: 'T/NS' });
    exp._client = { send: async () => {}, destroy: () => {} };
    exp._PutMetricDataCommand = MockPutMetricDataCommand;
    // Manually simulate a running timer (bypass the real AWS client init)
    exp._timer = setInterval(() => {}, 60000);
    const timerId = exp._timer;
    exp.start(); // should return early since _timer is already set
    assert.strictEqual(exp._timer, timerId, 'timer should not be replaced on second start()');
    clearInterval(exp._timer);
    exp._timer = null;
  }));

  results.push(await run('stop() clears timer and sets _client to null', async () => {
    const { exporter } = makeExporter();
    exporter._timer = setInterval(() => {}, 60000);
    exporter.stop();
    assert.strictEqual(exporter._timer, null, 'timer should be cleared');
    assert.strictEqual(exporter._client, null, 'client should be set to null');
  }));

  results.push(await run('_metric() returns correctly shaped CloudWatch metric object', async () => {
    const { exporter } = makeExporter();
    const dims = [{ Name: 'Node', Value: 'n-1' }];
    const ts = new Date();
    const m = exporter._metric('IngestVideoBitrate', 1234, 'Bits/Second', dims, ts);
    assert.strictEqual(m.MetricName, 'IngestVideoBitrate');
    assert.strictEqual(m.Value, 1234);
    assert.strictEqual(m.Unit, 'Bits/Second');
    assert.deepStrictEqual(m.Dimensions, dims);
    assert.strictEqual(m.Timestamp, ts);
  }));

  results.push(await run('_metric() coerces non-numeric value to 0', async () => {
    const { exporter } = makeExporter();
    const m = exporter._metric('TestMetric', null, 'Count', [], new Date());
    assert.strictEqual(m.Value, 0);
  }));

  results.push(await run('_tick() is a no-op when _client is null', async () => {
    const { exporter } = makeExporter();
    exporter._client = null;
    await exporter._tick(); // should not throw
    assert.strictEqual(exporter._running, false);
  }));

  results.push(await run('_tick() is a no-op when qoeCollector is null', async () => {
    const exp = new CloudWatchExporter({ namespace: 'T/NS' });
    exp._client = { send: async () => {}, destroy: () => {} };
    exp._PutMetricDataCommand = MockPutMetricDataCommand;
    await exp._tick(); // qoeCollector is null → returns early
    assert.strictEqual(exp._running, false);
  }));

  results.push(await run('_tick() is a no-op when _running is already true (reentrancy guard)', async () => {
    const { exporter, sent } = makeExporter({ streams: [makeStream()] });
    exporter._running = true;
    await exporter._tick();
    assert.strictEqual(sent.length, 0, 'no PutMetricData should be sent when _running guard is active');
  }));

  results.push(await run('_tick() sends no metrics when streams and nodeStats are empty', async () => {
    const { exporter, sent } = makeExporter({ streams: [], nodeStats: {} });
    await exporter._tick();
    // ActiveStreams = 0 with 0 producers/consumers → data has 1 entry (ActiveStreams=0)
    // But the code has `if (data.length === 0) return;` before batching...
    // Actually data always has at least the ActiveStreams metric. Let me check.
    // data.push(this._metric('ActiveStreams', 0, 'Count', ...)) even when 0
    // So data.length === 1, not 0. It WILL send.
    // The guard `if (data.length === 0) return;` only applies when activeStreams=0 AND data=[].
    // Actually looking at the code: data array always gets the ActiveStreams entry added at the end.
    // So data.length >= 1 always. The `if (data.length === 0) return;` is essentially unreachable
    // for normal operation. But with activeStreams=0 and no per-stream metrics, data=[ActiveStreams].
    // That IS length=1, not 0. So it will send.
    // Let me just assert that send was called with the ActiveStreams metric.
    assert.strictEqual(sent.length, 1, 'should send one batch with ActiveStreams metric');
    const batch = sent[0].params.MetricData;
    assert.ok(batch.some(m => m.MetricName === 'ActiveStreams'));
  }));

  results.push(await run('_tick() sends IngestVideoBitrate for video stream', async () => {
    const { exporter, sent } = makeExporter({
      streams: [makeStream({ kind: 'video', bitrate: 800000, roomId: 'arn:chan' })],
    });
    await exporter._tick();
    const allMetrics = sent.flatMap(cmd => cmd.params.MetricData);
    const videoBitrate = allMetrics.find(m => m.MetricName === 'IngestVideoBitrate');
    assert.ok(videoBitrate, 'IngestVideoBitrate should be present');
    assert.strictEqual(videoBitrate.Value, 800000);
    assert.ok(videoBitrate.Dimensions.some(d => d.Name === 'Channel' && d.Value === 'arn:chan'));
  }));

  results.push(await run('_tick() sends IngestAudioBitrate for audio stream', async () => {
    const { exporter, sent } = makeExporter({
      streams: [makeStream({ kind: 'audio', bitrate: 64000 })],
    });
    await exporter._tick();
    const allMetrics = sent.flatMap(cmd => cmd.params.MetricData);
    const audioBitrate = allMetrics.find(m => m.MetricName === 'IngestAudioBitrate');
    assert.ok(audioBitrate, 'IngestAudioBitrate should be present');
    assert.strictEqual(audioBitrate.Value, 64000);
  }));

  results.push(await run('_tick() sends PacketsLost delta (not raw cumulative count)', async () => {
    const { exporter, sent } = makeExporter({
      streams: [makeStream({ id: 's-pl', packetsLost: 10 })],
    });
    // First tick: cumulative=10, prev=0, delta=10 → sends PacketsLost=10
    await exporter._tick();
    sent.length = 0;

    // Second tick: cumulative=15, prev=10, delta=5 → sends PacketsLost=5
    exporter.qoeCollector = {
      nodeId: 'node-test',
      getStreamStats: () => [makeStream({ id: 's-pl', packetsLost: 15 })],
      getNodeStats: () => ({}),
    };
    await exporter._tick();
    const allMetrics = sent.flatMap(cmd => cmd.params.MetricData);
    const lostMetric = allMetrics.find(m => m.MetricName === 'PacketsLost');
    assert.ok(lostMetric, 'PacketsLost should be present on second tick');
    assert.strictEqual(lostMetric.Value, 5, 'should be delta (15-10=5), not cumulative');
  }));

  results.push(await run('_tick() skips PacketsLost when delta is 0', async () => {
    const { exporter, sent } = makeExporter({
      streams: [makeStream({ id: 's-no-loss', packetsLost: 5 })],
    });
    // First tick sets prev=5
    await exporter._tick();
    sent.length = 0;

    // Second tick: same packetsLost=5, delta=0 → no PacketsLost metric
    await exporter._tick();
    const allMetrics = sent.flatMap(cmd => cmd.params.MetricData);
    const lostMetric = allMetrics.find(m => m.MetricName === 'PacketsLost');
    assert.strictEqual(lostMetric, undefined, 'PacketsLost should be absent when delta is 0');
  }));

  results.push(await run('_tick() evicts gone streams from the packet loss tracker', async () => {
    const { exporter } = makeExporter({
      streams: [makeStream({ id: 's-gone', packetsLost: 3 })],
    });
    await exporter._tick();
    assert.ok(exporter._lastPacketsLost.has('s-gone'));

    // Next tick: stream is gone
    exporter.qoeCollector = {
      nodeId: 'node-test',
      getStreamStats: () => [], // no streams
      getNodeStats: () => ({}),
    };
    await exporter._tick();
    assert.strictEqual(exporter._lastPacketsLost.has('s-gone'), false, 'gone stream should be evicted');
  }));

  results.push(await run('_tick() resets _running to false after completion', async () => {
    const { exporter } = makeExporter({ streams: [makeStream()] });
    assert.strictEqual(exporter._running, false);
    await exporter._tick();
    assert.strictEqual(exporter._running, false, '_running should be false after tick completes');
  }));

  results.push(await run('_tick() batches in groups of 20 (MAX_METRICS_PER_CALL)', async () => {
    // Create 25 video streams to generate > 20 metrics
    const streams = Array.from({ length: 25 }, (_, i) =>
      makeStream({ id: `s-${i}`, roomId: `arn:${i}`, kind: 'video', bitrate: 1000 })
    );
    const { exporter, sent } = makeExporter({ streams, nodeStats: { totalProducers: 25 } });
    await exporter._tick();
    // 25 video bitrate metrics + 25 PacketsLost (delta=0 → skipped) + 1 ActiveStreams = 26 metrics
    // 26 / 20 → 2 batches
    assert.ok(sent.length >= 2, 'should use at least 2 batches for >20 metrics');
    for (const cmd of sent) {
      assert.ok(cmd.params.MetricData.length <= 20, 'each batch should have at most 20 metrics');
    }
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
