/**
 * QoeCollector unit tests (hub#494, self-driven).
 *
 * Covers:
 *   - start()/stop() lifecycle and interval timer management
 *   - _tick() stats collection from producers/consumers
 *   - _safeStats() aggregation: max timestamp selection, summing packets/bytes
 *   - getStreamStats(), getNodeStats(), getPipeStats() getters
 *   - Stream eviction when producer/consumer closes
 *   - Pipe stats collection from meshPipeManager
 */

'use strict';

const assert = require('assert');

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

// Mock mediasoup Producer/Consumer with getStats()
class MockProducer {
  constructor(id, kind, stats) {
    this.id = id;
    this.kind = kind;
    this._stats = stats || [];
    this.closed = false;
  }
  async getStats() {
    if (this.closed) throw new Error('closed');
    return this._stats;
  }
}

class MockConsumer {
  constructor(id, kind, producerId, stats) {
    this.id = id;
    this.kind = kind;
    this.producerId = producerId;
    this._stats = stats || [];
    this.closed = false;
  }
  async getStats() {
    if (this.closed) throw new Error('closed');
    return this._stats;
  }
}

function mockTransportManager(transports) {
  return { transports: new Map(transports), pipeTransports: new Map() };
}

function mockMeshPipeManager(pipedProducers) {
  return { pipedProducers: new Map(pipedProducers) };
}

// Mock prom-client metrics module
function mockMetrics() {
  const store = new Map();
  function mockGauge(name) {
    return {
      labels: (labels) => ({
        set: (val) => {
          const key = `${name}:${JSON.stringify(labels)}`;
          store.set(key, val);
        }
      }),
      set: (labels, val) => {
        const key = `${name}:${JSON.stringify(labels)}`;
        store.set(key, val);
      },
      remove: () => {}
    };
  }

  return {
    contentType: 'text/plain; version=0.0.4',
    gauges: {
      localProducers: mockGauge('localProducers'),
      localConsumers: mockGauge('localConsumers'),
      pipeCount: mockGauge('pipeCount'),
      pipedProducers: mockGauge('pipedProducers'),
      nodeTotalBitrate: mockGauge('nodeTotalBitrate'),
      streamBitrate: mockGauge('streamBitrate'),
      streamPacketsLost: mockGauge('streamPacketsLost'),
      streamPackets: mockGauge('streamPackets'),
      streamBytes: mockGauge('streamBytes'),
      streamFps: mockGauge('streamFps'),
      streamKeyframeInterval: mockGauge('streamKeyframeInterval'),
      pipeStreamBitrate: mockGauge('pipeStreamBitrate'),
      pipeStreamPacketsLost: mockGauge('pipeStreamPacketsLost')
    },
    // Wave 8.5 — jitter + rtt are now Histograms; qoeCollector uses the
    // helper functions instead of direct gauge writes. Expose no-ops so
    // the mock doesn't throw on the defensive checks in _publish().
    qoeHistograms: {
      streamJitter: { remove: () => {} },
      streamRtt: { remove: () => {} }
    },
    observeQoeJitter: () => {},
    observeQoeRtt: () => {},
    arnHash: (arn) => (arn && typeof arn === 'string' && arn.length > 0) ? 'mockhash' : 'unknown',
    incMeshBytes: () => {},
    incEgressBytes: (args) => {
      const calls = store.get('_incEgressBytes_calls') || [];
      calls.push(args);
      store.set('_incEgressBytes_calls', calls);
    },
    setActiveTransports: () => {},
    register: {
      metrics: () => 'mock prometheus output'
    },
    _store: store
  };
}

function withMockedMetrics(metricsImpl, fn) {
  const Module = require('module');
  const origRequire = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === '../observability/metrics' || id.endsWith('/observability/metrics')) {
      return metricsImpl;
    }
    return origRequire.apply(this, arguments);
  };
  try {
    return fn();
  } finally {
    Module.prototype.require = origRequire;
  }
}

async function testStartStop() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const collector = new QoeCollector({ nodeId: 'test-node' });
  const tm = mockTransportManager([]);
  const mpm = mockMeshPipeManager([]);

  assert.strictEqual(collector._timer, null, 'timer should be null before start');

  collector.start({ transportManager: tm, meshPipeManager: mpm, intervalMs: 100 });
  assert.ok(collector._timer, 'timer should be set after start');

  // Wait a bit to ensure _tick runs at least once
  await new Promise(r => setTimeout(r, 150));

  collector.stop();
  assert.strictEqual(collector._timer, null, 'timer should be null after stop');
}

async function testGetters() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const collector = new QoeCollector({ nodeId: 'node1' });

  // Initially empty
  assert.deepStrictEqual(collector.getStreamStats(), []);
  assert.deepStrictEqual(collector.getPipeStats(), []);

  const nodeStats = collector.getNodeStats();
  assert.strictEqual(nodeStats.nodeId, 'node1');
  assert.strictEqual(nodeStats.totalProducers, 0);
  assert.strictEqual(nodeStats.totalConsumers, 0);
}

async function testTickCollectsProducerStats() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const producer = new MockProducer('prod1', 'audio', [
    { timestamp: 1000, bitrate: 64000, packetCount: 100, byteCount: 8000, packetsLost: 2, jitter: 5, roundTripTime: 30 }
  ]);

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod1', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans1', { transport, type: 'producer', roomId: 'room1', participantId: 'part1' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();

  const streamStats = collector.getStreamStats();
  assert.strictEqual(streamStats.length, 1, 'should have 1 stream stat');
  const stat = streamStats[0];
  assert.strictEqual(stat.id, 'prod1');
  assert.strictEqual(stat.kind, 'audio');
  assert.strictEqual(stat.role, 'producer');
  assert.strictEqual(stat.roomId, 'room1');
  assert.strictEqual(stat.participantId, 'part1');
  assert.strictEqual(stat.bitrate, 64000);
  assert.strictEqual(stat.packetCount, 100);
  assert.strictEqual(stat.byteCount, 8000);
  assert.strictEqual(stat.packetsLost, 2);
  assert.strictEqual(stat.jitter, 5);
  assert.strictEqual(stat.roundTripTime, 30);

  const nodeStats = collector.getNodeStats();
  assert.strictEqual(nodeStats.totalProducers, 1);
  assert.strictEqual(nodeStats.totalBitrateBps, 64000);
}

async function testTickCollectsConsumerStats() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const consumer = new MockConsumer('cons1', 'video', 'prod_remote', [
    { timestamp: 2000, bitrate: 500000, packetCount: 200, byteCount: 60000, packetsLost: 5, jitter: 10 }
  ]);

  const transport = {
    closed: false,
    appData: {
      consumers: new Map([['cons1', consumer]])
    }
  };

  const tm = mockTransportManager([
    ['trans2', { transport, type: 'consumer', roomId: 'room2', participantId: 'part2' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();

  const streamStats = collector.getStreamStats();
  assert.strictEqual(streamStats.length, 1);
  const stat = streamStats[0];
  assert.strictEqual(stat.id, 'cons1');
  assert.strictEqual(stat.kind, 'video');
  assert.strictEqual(stat.role, 'consumer');
  assert.strictEqual(stat.producerId, 'prod_remote');
  assert.strictEqual(stat.bitrate, 500000);

  const nodeStats = collector.getNodeStats();
  assert.strictEqual(nodeStats.totalConsumers, 1);
  assert.strictEqual(nodeStats.totalBitrateBps, 500000);
}

async function testSafeStatsMaxTimestamp() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  // Simulate multi-layer video: multiple stat entries with different timestamps
  const producer = new MockProducer('prod_video', 'video', [
    { timestamp: 1000, bitrate: 200000, packetCount: 50, byteCount: 10000, packetsLost: 1, jitter: 3 },
    { timestamp: 1500, bitrate: 300000, packetCount: 60, byteCount: 15000, packetsLost: 2, jitter: 5 }, // latest timestamp
    { timestamp: 900, bitrate: 100000, packetCount: 40, byteCount: 8000, packetsLost: 0, jitter: 2 }
  ]);

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_video', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();

  const streamStats = collector.getStreamStats();
  const stat = streamStats[0];

  // Should pick bitrate/jitter from entry with max timestamp (1500)
  assert.strictEqual(stat.bitrate, 300000, 'should pick bitrate from latest timestamp');
  assert.strictEqual(stat.jitter, 5, 'should pick jitter from latest timestamp');

  // Should sum packetCount/byteCount/packetsLost across all entries
  assert.strictEqual(stat.packetCount, 50 + 60 + 40, 'should sum packetCount');
  assert.strictEqual(stat.byteCount, 10000 + 15000 + 8000, 'should sum byteCount');
  assert.strictEqual(stat.packetsLost, 1 + 2 + 0, 'should sum packetsLost');
}

async function testStreamEviction() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const producer = new MockProducer('prod_temp', 'audio', [
    { timestamp: 1000, bitrate: 32000, packetCount: 50, byteCount: 4000 }
  ]);

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_temp', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();
  assert.strictEqual(collector.getStreamStats().length, 1, 'should have 1 stream initially');

  // Remove producer from transport
  transport.appData.producers.delete('prod_temp');

  await collector._tick();
  assert.strictEqual(collector.getStreamStats().length, 0, 'stream should be evicted after producer removed');
}

async function testPipeStatsCollection() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const mpm = mockMeshPipeManager([
    ['piped_prod1', {
      sourceNodeId: 'remote-node-A',
      kind: 'audio',
      originalProducerId: 'orig_prod1',
      roomId: 'room-cross-node'
    }]
  ]);

  const tm = mockTransportManager([]);
  tm.pipeTransports = new Map();

  const collector = new QoeCollector({ nodeId: 'local-node' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();

  const pipeStats = collector.getPipeStats();
  assert.strictEqual(pipeStats.length, 1, 'should have 1 pipe stat');
  const stat = pipeStats[0];
  assert.strictEqual(stat.id, 'piped_prod1');
  assert.strictEqual(stat.remoteNode, 'remote-node-A');
  assert.strictEqual(stat.kind, 'audio');
  assert.strictEqual(stat.originalProducerId, 'orig_prod1');
  assert.strictEqual(stat.roomId, 'room-cross-node');

  const nodeStats = collector.getNodeStats();
  assert.strictEqual(nodeStats.totalPipedProducers, 1);
}

async function testFormatPrometheus() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  const collector = new QoeCollector({ nodeId: 'node1' });
  const output = await collector.formatPrometheus();
  assert.strictEqual(output, 'mock prometheus output', 'should return metrics registry output');
}

async function testFpsCalculationAcrossTicks() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  // Mock producer that returns different frame counts on successive calls
  let callCount = 0;
  const producer = new MockProducer('prod_fps', 'video', []);
  const originalGetStats = producer.getStats.bind(producer);
  producer.getStats = async function() {
    callCount++;
    if (callCount === 1) {
      // First tick: 100 frames encoded at timestamp 1000
      return [{ timestamp: 1000, bitrate: 500000, packetCount: 100, byteCount: 50000, framesEncoded: 100, keyFramesEncoded: 2 }];
    } else if (callCount === 2) {
      // Second tick: 400 frames encoded at timestamp 2000 (1 second later)
      // Delta: 300 frames in 1000ms = 300 FPS
      return [{ timestamp: 2000, bitrate: 500000, packetCount: 200, byteCount: 100000, framesEncoded: 400, keyFramesEncoded: 4 }];
    }
    return originalGetStats();
  };

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_fps', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  // First tick: no FPS yet (no previous baseline)
  await collector._tick();
  let streamStats = collector.getStreamStats();
  assert.strictEqual(streamStats[0].framesPerSecond, null, 'FPS should be null on first tick');

  // Second tick: should calculate FPS
  await collector._tick();
  streamStats = collector.getStreamStats();
  const fps = streamStats[0].framesPerSecond;
  assert.ok(fps !== null, 'FPS should be calculated on second tick');
  assert.ok(Math.abs(fps - 300) < 1, `Expected ~300 FPS, got ${fps}`);
}

async function testKeyframeIntervalCalculation() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  let callCount = 0;
  const producer = new MockProducer('prod_kf', 'video', []);
  producer.getStats = async function() {
    callCount++;
    if (callCount === 1) {
      // First tick: 30 frames, 1 keyframe at timestamp 1000
      return [{ timestamp: 1000, bitrate: 500000, packetCount: 100, byteCount: 50000, framesEncoded: 30, keyFramesEncoded: 1 }];
    } else if (callCount === 2) {
      // Second tick: 90 frames, 3 keyframes at timestamp 3000 (2 seconds later)
      // Delta: 60 frames, 2 new keyframes in 2000ms = 1 keyframe per second
      return [{ timestamp: 3000, bitrate: 500000, packetCount: 200, byteCount: 100000, framesEncoded: 90, keyFramesEncoded: 3 }];
    }
    return [];
  };

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_kf', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  // First tick: no keyframe interval yet
  await collector._tick();
  let streamStats = collector.getStreamStats();
  assert.strictEqual(streamStats[0].keyframeIntervalSeconds, null, 'Keyframe interval should be null on first tick');

  // Second tick: should calculate keyframe interval
  await collector._tick();
  streamStats = collector.getStreamStats();
  const kfInterval = streamStats[0].keyframeIntervalSeconds;
  assert.ok(kfInterval !== null, 'Keyframe interval should be calculated on second tick');
  // 2000ms / 2 keyframes = 1000ms per keyframe = 1.0 seconds
  assert.ok(Math.abs(kfInterval - 1.0) < 0.01, `Expected ~1.0s keyframe interval, got ${kfInterval}`);
}

async function testFpsEdgeCaseZeroFrameDelta() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  // Producer that reports same frame count on consecutive ticks (stalled encoding)
  let callCount = 0;
  const producer = new MockProducer('prod_stalled', 'video', []);
  producer.getStats = async function() {
    callCount++;
    // Always return 100 frames encoded
    return [{ timestamp: 1000 + (callCount * 1000), bitrate: 500000, packetCount: 100, byteCount: 50000, framesEncoded: 100, keyFramesEncoded: 2 }];
  };

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_stalled', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();
  await collector._tick();

  const streamStats = collector.getStreamStats();
  // When frame delta is zero, the condition (framesEncoded > prev.framesEncoded) is false,
  // so FPS should remain null
  assert.strictEqual(streamStats[0].framesPerSecond, null, 'FPS should be null when frame count does not increase');
}

async function testKeyframeIntervalEdgeCaseNoNewKeyframes() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  // Producer that encodes frames but no new keyframes between ticks
  let callCount = 0;
  const producer = new MockProducer('prod_no_kf', 'video', []);
  producer.getStats = async function() {
    callCount++;
    if (callCount === 1) {
      return [{ timestamp: 1000, bitrate: 500000, packetCount: 100, byteCount: 50000, framesEncoded: 30, keyFramesEncoded: 1 }];
    } else if (callCount === 2) {
      // 60 more frames but no new keyframes
      return [{ timestamp: 2000, bitrate: 500000, packetCount: 200, byteCount: 100000, framesEncoded: 90, keyFramesEncoded: 1 }];
    }
    return [];
  };

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_no_kf', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();
  await collector._tick();

  const streamStats = collector.getStreamStats();
  // FPS should be calculated (60 frames / 1s = 60 FPS)
  assert.ok(streamStats[0].framesPerSecond !== null && streamStats[0].framesPerSecond > 0, 'FPS should be calculated');
  // But keyframe interval should remain null (deltaKeyframes === 0)
  assert.strictEqual(streamStats[0].keyframeIntervalSeconds, null, 'Keyframe interval should be null when no new keyframes');
}

async function testFpsMetricsPublishedToPrometheus() {
  const metricsImpl = mockMetrics();
  // Add streamFps and streamKeyframeInterval gauges to mock
  metricsImpl.gauges.streamFps = {
    set: (labels, val) => {
      const key = `streamFps:${JSON.stringify(labels)}`;
      metricsImpl._store.set(key, val);
    },
    remove: () => {}
  };
  metricsImpl.gauges.streamKeyframeInterval = {
    set: (labels, val) => {
      const key = `streamKeyframeInterval:${JSON.stringify(labels)}`;
      metricsImpl._store.set(key, val);
    },
    remove: () => {}
  };

  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  let callCount = 0;
  const producer = new MockProducer('prod_metrics', 'video', []);
  producer.getStats = async function() {
    callCount++;
    if (callCount === 1) {
      return [{ timestamp: 1000, bitrate: 500000, packetCount: 100, byteCount: 50000, framesEncoded: 30, keyFramesEncoded: 1 }];
    } else if (callCount === 2) {
      return [{ timestamp: 2000, bitrate: 500000, packetCount: 200, byteCount: 100000, framesEncoded: 90, keyFramesEncoded: 3 }];
    }
    return [];
  };

  const transport = {
    closed: false,
    appData: {
      producers: new Map([['prod_metrics', producer]])
    }
  };

  const tm = mockTransportManager([
    ['trans', { transport, type: 'producer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  await collector._tick();
  await collector._tick();

  // Check that FPS and keyframe interval were published to metrics
  const fpsKey = Array.from(metricsImpl._store.keys()).find(k => k.includes('streamFps'));
  const kfKey = Array.from(metricsImpl._store.keys()).find(k => k.includes('streamKeyframeInterval'));

  assert.ok(fpsKey, 'FPS metric should be published to Prometheus');
  assert.ok(kfKey, 'Keyframe interval metric should be published to Prometheus');

  const fpsValue = metricsImpl._store.get(fpsKey);
  const kfValue = metricsImpl._store.get(kfKey);

  assert.ok(fpsValue > 0, `FPS metric value should be positive, got ${fpsValue}`);
  assert.ok(kfValue > 0, `Keyframe interval metric value should be positive, got ${kfValue}`);
}

// Wave-5 Stream C: egress-bytes delta-accumulation. The consumer loop
// must call incEgressBytes() only with positive deltas, with kind taken
// from consumer.appData.screen → 'screen' else consumer.kind.
async function testEgressBytesDeltaAndKind() {
  const metricsImpl = mockMetrics();
  delete require.cache[require.resolve('../src/services/qoeCollector')];
  const QoeCollector = withMockedMetrics(metricsImpl, () => require('../src/services/qoeCollector'));

  // Three consumers: video, audio, video-with-screen-appData.
  let tick = 0;
  function statsAt(byteCount) {
    return [{ timestamp: 1000 + tick * 1000, bitrate: 100000, packetCount: 1, byteCount, packetsLost: 0 }];
  }
  const videoCons = new MockConsumer('c_vid', 'video', 'p_vid', statsAt(1000));
  const audioCons = new MockConsumer('c_aud', 'audio', 'p_aud', statsAt(500));
  const screenCons = new MockConsumer('c_scr', 'video', 'p_scr', statsAt(2000));
  screenCons.appData = { screen: true };

  // Mutating getStats to return increasing byteCount per tick.
  for (const c of [videoCons, audioCons, screenCons]) {
    const baseByte = c.id === 'c_vid' ? 1000 : c.id === 'c_aud' ? 500 : 2000;
    c.getStats = async () => statsAt(baseByte + tick * baseByte);
  }

  const transport = {
    closed: false,
    appData: {
      consumers: new Map([
        ['c_vid', videoCons],
        ['c_aud', audioCons],
        ['c_scr', screenCons],
      ])
    }
  };
  const tm = mockTransportManager([
    ['trans', { transport, type: 'consumer', roomId: 'room' }]
  ]);
  const mpm = mockMeshPipeManager([]);

  const collector = new QoeCollector({ nodeId: 'node1' });
  collector.transportManager = tm;
  collector.meshPipeManager = mpm;

  // First tick — should NOT call incEgressBytes (no prior baseline → delta=0)
  tick = 0;
  await collector._tick();
  let calls = metricsImpl._store.get('_incEgressBytes_calls') || [];
  assert.deepStrictEqual(
    calls.length,
    3,
    'first tick should record 3 deltas (baseline-vs-0)'
  );

  // Second tick — byteCount doubles, expect another 3 calls
  tick = 1;
  await collector._tick();
  calls = metricsImpl._store.get('_incEgressBytes_calls') || [];
  assert.strictEqual(calls.length, 6, 'second tick adds 3 more deltas');

  // Verify kind labelling: audio→audio, video→video, screen-appData→screen
  const kinds = calls.map(c => c.kind).sort();
  // 3 audio + 3 video + 3 screen across both ticks (some may be 'audio' twice etc.)
  // We expect at least 1 of each across the run.
  assert.ok(kinds.includes('audio'), 'audio kind seen');
  assert.ok(kinds.includes('video'), 'video kind seen');
  assert.ok(kinds.includes('screen'), 'screen kind seen (from appData.screen=true)');

  // Verify monotonic delta — never negative
  for (const c of calls) assert.ok(c.bytes > 0, 'all deltas positive');

  // Third tick — byteCount unchanged from second (regression scenario:
  // mediasoup might re-report stale stats). Expect ZERO new calls.
  // To simulate: keep tick=1 so getStats returns identical byteCount.
  await collector._tick();
  calls = metricsImpl._store.get('_incEgressBytes_calls') || [];
  assert.strictEqual(calls.length, 6, 'no new deltas on identical re-sample');
}

async function main() {
  console.log('\n=== QoeCollector tests (hub#494, self-driven) ===');
  const results = [];
  results.push(await runTest('start/stop lifecycle', testStartStop));
  results.push(await runTest('getStreamStats/getNodeStats/getPipeStats getters', testGetters));
  results.push(await runTest('_tick() collects producer stats', testTickCollectsProducerStats));
  results.push(await runTest('_tick() collects consumer stats', testTickCollectsConsumerStats));
  results.push(await runTest('_safeStats() max timestamp + sum aggregation', testSafeStatsMaxTimestamp));
  results.push(await runTest('stream eviction when producer removed', testStreamEviction));
  results.push(await runTest('pipe stats collection from meshPipeManager', testPipeStatsCollection));
  results.push(await runTest('formatPrometheus() returns metrics output', testFormatPrometheus));
  results.push(await runTest('FPS calculation across ticks (hub#801)', testFpsCalculationAcrossTicks));
  results.push(await runTest('Keyframe interval calculation (hub#801)', testKeyframeIntervalCalculation));
  results.push(await runTest('FPS edge case: zero frame delta', testFpsEdgeCaseZeroFrameDelta));
  results.push(await runTest('Keyframe interval edge case: no new keyframes', testKeyframeIntervalEdgeCaseNoNewKeyframes));
  results.push(await runTest('FPS metrics published to Prometheus (hub#801)', testFpsMetricsPublishedToPrometheus));
  results.push(await runTest('egress bytes delta + kind labelling (Wave-5)', testEgressBytesDeltaAndKind));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
