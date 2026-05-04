/**
 * TapManager unit tests (hub#490, self-driven).
 *
 * Covers:
 *   - createTap() for RTP, webhook-PCM, WHIP destination types
 *   - findProducersForChannel() helper discovery logic
 *   - deleteTap() cleanup (transports, consumers, ffmpeg proc, SDP file)
 *   - listTaps() filtering by arn
 *   - Redis persistence/restore lifecycle
 *   - NO_PRODUCERS error handling when channel has no matching producers
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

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

// Mock mediasoup router/transport/consumer
class MockTransport extends EventEmitter {
  constructor(id, listenInfo) {
    super();
    this.id = id;
    this.closed = false;
    this._listenInfo = listenInfo;
    this._connectedIp = null;
    this._connectedPort = null;
  }
  async connect({ ip, port }) {
    this._connectedIp = ip;
    this._connectedPort = port;
  }
  async consume({ producerId, rtpCapabilities, paused }) {
    return new MockConsumer(`consumer_${producerId}`, 'audio', producerId);
  }
  close() { this.closed = true; }
}

class MockConsumer extends EventEmitter {
  constructor(id, kind, producerId) {
    super();
    this.id = id;
    this.kind = kind;
    this.producerId = producerId;
    this.rtpParameters = {
      codecs: [{ payloadType: 111, mimeType: 'audio/opus', clockRate: 48000 }]
    };
    this.closed = false;
  }
  close() { this.closed = true; }
}

class MockRouter {
  constructor() {
    this._transportIdSeq = 0;
    this.rtpCapabilities = { codecs: [], headerExtensions: [] };
  }
  async createPlainTransport({ listenInfo, rtcpMux, comedia }) {
    this._transportIdSeq += 1;
    const id = `plain_${this._transportIdSeq}`;
    return new MockTransport(id, listenInfo);
  }
}

function mockTransportManager() {
  return { transports: new Map() };
}

function mockChannelStore() {
  return {};
}

function mockRoomManager(rooms) {
  return {
    getRoom: (arn) => rooms[arn] || null
  };
}

function mockMeshPipeManager(pipedProducers) {
  return { pipedProducers: new Map(pipedProducers) };
}

function mockRedisMesh(connected = true) {
  const store = new Map();
  return {
    connected,
    client: {
      async keys(pattern) {
        const all = [];
        for (const k of store.keys()) {
          if (pattern === '*' || pattern === 'tap:*') {
            if (k.startsWith('tap:')) all.push(k);
          }
        }
        return all;
      },
      async hSet(key, fields) {
        store.set(key, fields);
      },
      async hGetAll(key) {
        return store.get(key) || null;
      },
      async del(key) {
        store.delete(key);
      }
    },
    _store: store
  };
}

// Mock child_process spawn for ffmpeg
function mockSpawn(command, args, opts) {
  const proc = new EventEmitter();
  proc.pid = Math.floor(Math.random() * 10000);
  proc.killed = false;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = (signal) => {
    proc.killed = true;
    proc.emit('exit', null, signal);
  };
  // Simulate ffmpeg starting immediately
  setImmediate(() => proc.stderr.emit('data', Buffer.from('ffmpeg version 4.4\n')));
  return proc;
}

const origSpawn = require('child_process').spawn;
const Module = require('module');
const origRequire = Module.prototype.require;

function withMocks(mocks, fn) {
  Module.prototype.require = function (id) {
    if (id === 'child_process') {
      return { spawn: mocks.spawn || mockSpawn };
    }
    return origRequire.apply(this, arguments);
  };
  try {
    return fn();
  } finally {
    Module.prototype.require = origRequire;
  }
}

async function testCreateRtpTap() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:test': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }],
            ['prod_video', { id: 'prod_video', kind: 'video' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  const tap = await mgr.createTap({
    arn: 'arn:test',
    kinds: ['audio', 'video'],
    destination: { type: 'rtp', target: '192.0.2.1:5004' }
  });

  assert.ok(tap.tapId.startsWith('tap_'), 'tapId should start with tap_');
  assert.strictEqual(tap.arn, 'arn:test');
  assert.deepStrictEqual(tap.kinds, ['audio', 'video']);
  assert.strictEqual(tap.destination.type, 'rtp');

  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.transports.length, 2, 'should have 2 transports (audio + video)');
  assert.strictEqual(session.consumers.length, 2, 'should have 2 consumers');

  // Check that transports are registered with transportManager
  for (const t of session.transports) {
    assert.ok(transportManager.transports.has(t.id), 'transport should be in transportManager');
    const entry = transportManager.transports.get(t.id);
    assert.strictEqual(entry.type, 'plain-tap');
    assert.strictEqual(entry.roomId, 'arn:test');
    assert.strictEqual(entry.tapId, tap.tapId);
  }

  // Check that transport was connected to target
  const t0 = session.transports[0];
  assert.strictEqual(t0._connectedIp, '192.0.2.1');
  assert.strictEqual(t0._connectedPort, 5004);
}

async function testCreateWebhookPcmTap() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:pcm': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  const tap = await mgr.createTap({
    arn: 'arn:pcm',
    kinds: ['audio'],
    destination: { type: 'webhook-pcm', url: 'http://transcriber.example/audio', chunkMs: 100 }
  });

  assert.strictEqual(tap.destination.type, 'webhook-pcm');
  const session = mgr.taps.get(tap.tapId);
  assert.ok(session.ffmpegProc, 'should have ffmpeg process');
  assert.ok(!session.ffmpegProc.killed, 'ffmpeg should be running');
  assert.ok(session.sdpPath, 'should have SDP file path');

  // Check SDP file was written
  assert.ok(fs.existsSync(session.sdpPath), 'SDP file should exist');
  const sdp = fs.readFileSync(session.sdpPath, 'utf8');
  assert.ok(sdp.includes('m=audio'), 'SDP should contain audio m-line');
  assert.ok(sdp.includes('a=rtpmap:111 OPUS/48000'), 'SDP should contain opus rtpmap');

  // Cleanup
  await mgr.deleteTap(tap.tapId);
  assert.ok(session.ffmpegProc.killed, 'ffmpeg should be killed after deleteTap');
  assert.ok(!fs.existsSync(session.sdpPath), 'SDP file should be deleted');
}

async function testCreateWhipTap() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:whip': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  // WHIP tap currently delegates to RTP tap with URL parsed for host:port
  const tap = await mgr.createTap({
    arn: 'arn:whip',
    kinds: ['audio'],
    destination: { type: 'whip', url: 'https://whip.example:7890/ingest', bearer: 'secret' }
  });

  assert.strictEqual(tap.destination.type, 'whip');
  const session = mgr.taps.get(tap.tapId);
  assert.ok(session.transports.length > 0, 'should have transport');

  // WHIP v1 implementation extracts host from URL and defaults port to 5004 or parses from URL
  const t = session.transports[0];
  assert.strictEqual(t._connectedIp, 'whip.example');
  assert.strictEqual(t._connectedPort, 7890);
}

async function testDeleteTapCleanup() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:del': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  const tap = await mgr.createTap({
    arn: 'arn:del',
    kinds: ['audio'],
    destination: { type: 'rtp', target: '203.0.113.5:6000' }
  });

  const session = mgr.taps.get(tap.tapId);
  const transportIds = session.transports.map(t => t.id);

  // Verify transports are registered
  for (const id of transportIds) {
    assert.ok(transportManager.transports.has(id), 'transport should be registered before delete');
  }

  const deleted = await mgr.deleteTap(tap.tapId);
  assert.strictEqual(deleted, true, 'deleteTap should return true for existing tap');
  assert.ok(!mgr.taps.has(tap.tapId), 'tap should be removed from taps map');

  // Verify transports are closed and unregistered
  for (const t of session.transports) {
    assert.ok(t.closed, 'transport should be closed');
  }
  for (const c of session.consumers) {
    assert.ok(c.closed, 'consumer should be closed');
  }
  for (const id of transportIds) {
    assert.ok(!transportManager.transports.has(id), 'transport should be unregistered from transportManager');
  }

  // Delete non-existent tap should return false
  const deleted2 = await mgr.deleteTap('tap_nonexistent');
  assert.strictEqual(deleted2, false, 'deleteTap should return false for non-existent tap');
}

async function testListTaps() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:a': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }]
          ])
        }]
      ])
    },
    'arn:b': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_video', { id: 'prod_video', kind: 'video' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  const tap1 = await mgr.createTap({
    arn: 'arn:a',
    kinds: ['audio'],
    destination: { type: 'rtp', target: '192.0.2.1:5000' }
  });

  const tap2 = await mgr.createTap({
    arn: 'arn:b',
    kinds: ['video'],
    destination: { type: 'rtp', target: '192.0.2.2:5001' }
  });

  const allTaps = mgr.listTaps();
  assert.strictEqual(allTaps.length, 2, 'should list all taps');

  const tapsForA = mgr.listTaps('arn:a');
  assert.strictEqual(tapsForA.length, 1, 'should list only taps for arn:a');
  assert.strictEqual(tapsForA[0].arn, 'arn:a');

  const tapsForB = mgr.listTaps('arn:b');
  assert.strictEqual(tapsForB.length, 1, 'should list only taps for arn:b');
  assert.strictEqual(tapsForB[0].arn, 'arn:b');
}

async function testNoProducersError() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  // Empty room — no producers
  const roomManager = mockRoomManager({
    'arn:empty': { participants: new Map() }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  let threw = false;
  let code = null;
  try {
    await mgr.createTap({
      arn: 'arn:empty',
      kinds: ['audio'],
      destination: { type: 'rtp', target: '192.0.2.99:5000' }
    });
  } catch (err) {
    threw = true;
    code = err.code;
  }

  assert.ok(threw, 'should throw when no producers available');
  assert.strictEqual(code, 'NO_PRODUCERS', 'error code should be NO_PRODUCERS');
}

async function testRedisPersistAndRestore() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:persist': {
      participants: new Map([
        ['part1', {
          producers: new Map([
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }]
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  const tap = await mgr.createTap({
    arn: 'arn:persist',
    kinds: ['audio'],
    destination: { type: 'rtp', target: '198.51.100.42:9000' }
  });

  // Check Redis persisted the tap
  const keys = await redisMesh.client.keys('tap:*');
  assert.strictEqual(keys.length, 1, 'should have 1 tap in Redis');
  const data = await redisMesh.client.hGetAll(`tap:${tap.tapId}`);
  assert.strictEqual(data.arn, 'arn:persist');
  assert.strictEqual(JSON.parse(data.kinds)[0], 'audio');

  // Simulate pod restart: create a new TapManager instance
  const mgr2 = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  assert.strictEqual(mgr2.taps.size, 0, 'new manager should start with no taps');

  const restored = await mgr2.restoreFromRedis();
  assert.strictEqual(restored, 1, 'should restore 1 tap from Redis');
  assert.strictEqual(mgr2.taps.size, 1, 'new manager should have 1 tap after restore');

  const restoredTap = mgr2.listTaps('arn:persist')[0];
  assert.strictEqual(restoredTap.arn, 'arn:persist');
  assert.deepStrictEqual(restoredTap.kinds, ['audio']);
}

async function testFindProducersForChannelMeshPipe() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  // No local producers
  const roomManager = mockRoomManager({
    'arn:mesh': { participants: new Map() }
  });
  // But we have piped producers from remote node
  const meshPipeManager = mockMeshPipeManager([
    ['piped_audio', { roomId: 'arn:mesh', kind: 'audio', remoteNodeId: 'remote1' }],
    ['piped_video', { roomId: 'arn:mesh', kind: 'video', remoteNodeId: 'remote1' }]
  ]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });

  // createTap should find piped producers via meshPipeManager
  const tap = await mgr.createTap({
    arn: 'arn:mesh',
    kinds: ['audio', 'video'],
    destination: { type: 'rtp', target: '203.0.113.100:8000' }
  });

  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.consumers.length, 2, 'should consume both piped producers');
  assert.strictEqual(session.consumers[0].producerId, 'piped_audio');
  assert.strictEqual(session.consumers[1].producerId, 'piped_video');
}

async function main() {
  console.log('\n=== TapManager tests (hub#490, self-driven) ===');
  const results = [];
  results.push(await runTest('createTap RTP destination', testCreateRtpTap));
  results.push(await runTest('createTap webhook-PCM destination', testCreateWebhookPcmTap));
  results.push(await runTest('createTap WHIP destination', testCreateWhipTap));
  results.push(await runTest('deleteTap cleanup (transports, consumers, ffmpeg)', testDeleteTapCleanup));
  results.push(await runTest('listTaps filtering by arn', testListTaps));
  results.push(await runTest('NO_PRODUCERS error when channel empty', testNoProducersError));
  results.push(await runTest('Redis persist and restore lifecycle', testRedisPersistAndRestore));
  results.push(await runTest('findProducersForChannel discovers mesh piped producers', testFindProducersForChannelMeshPipe));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
