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
  constructor(id, listenInfo, localPort) {
    super();
    this.id = id;
    this.closed = false;
    this._listenInfo = listenInfo;
    // Mirror mediasoup PlainTransport.tuple — the actual UDP listen port
    // that producers fill in once `createPlainTransport` allocates one.
    this.tuple = { localPort: localPort || 0, protocol: 'udp' };
    this._connectedIp = null;
    this._connectedPort = null;
  }
  async connect({ ip, port }) {
    this._connectedIp = ip;
    this._connectedPort = port;
  }
  async consume({ producerId, paused }) {
    const kind = producerId.includes('video') ? 'video' : 'audio';
    return new MockConsumer(`consumer_${producerId}`, kind, producerId, !!paused);
  }
  close() { this.closed = true; }
}

class MockConsumer extends EventEmitter {
  constructor(id, kind, producerId, paused = false) {
    super();
    this.id = id;
    this.kind = kind;
    this.producerId = producerId;
    this.paused = paused;
    this.resumed = false;
    this.rtpParameters = {
      codecs: [{ payloadType: kind === 'video' ? 96 : 111, mimeType: `${kind}/opus`, clockRate: kind === 'video' ? 90000 : 48000 }]
    };
    // Match real producer codec mimeTypes
    if (kind === 'video') this.rtpParameters.codecs[0].mimeType = 'video/VP8';
    if (kind === 'audio') this.rtpParameters.codecs[0].mimeType = 'audio/opus';
    this.closed = false;
  }
  async resume() { this.paused = false; this.resumed = true; }
  close() { this.closed = true; }
}

class MockRouter {
  constructor() {
    this._transportIdSeq = 0;
    // Random-but-deterministic-ish local ports for the test mock so the
    // WHIP path can find tuple.localPort the same way mediasoup exposes it.
    this._portSeq = 40000;
    this.rtpCapabilities = { codecs: [], headerExtensions: [] };
  }
  async createPlainTransport({ listenInfo }) {
    this._transportIdSeq += 1;
    const id = `plain_${this._transportIdSeq}`;
    this._portSeq += 1;
    return new MockTransport(id, listenInfo, this._portSeq);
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
  const store = new Map();  // key -> HASH object
  const sets = new Map();   // key -> Set<string>  (for sAdd/sRem/sMembers/sUnion)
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
      },
      async sAdd(key, member) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(member);
      },
      async sRem(key, member) {
        if (sets.has(key)) sets.get(key).delete(member);
      },
      async sMembers(key) {
        const s = sets.get(key);
        return s ? [...s] : [];
      },
      async sUnion(keys) {
        const out = new Set();
        for (const k of keys) {
          const s = sets.get(k);
          if (s) for (const v of s) out.add(v);
        }
        return [...out];
      }
    },
    _store: store,
    _sets: sets,
  };
}

// Mock child_process spawn for ffmpeg
function mockSpawn() {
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
            ['prod_audio', { id: 'prod_audio', kind: 'audio' }],
            ['prod_video', { id: 'prod_video', kind: 'video' }],
          ])
        }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  // Capture the offer SDP the manager sends + assert offer shape.
  let capturedOffer = null;
  let capturedBearer = null;
  const whipPost = async (url, sdp, bearer) => {
    capturedOffer = sdp;
    capturedBearer = bearer;
    // Synthesize an SDP answer with two m-lines (audio then video) at known
    // remote ip:ports. The manager should connect each transport accordingly.
    const answer = [
      'v=0',
      'o=- 1 0 IN IP4 198.51.100.1',
      's=remote-whip',
      'c=IN IP4 198.51.100.1',
      't=0 0',
      'm=audio 50001 RTP/AVP 111',
      'a=rtpmap:111 OPUS/48000/2',
      'a=recvonly',
      'm=video 50002 RTP/AVP 96',
      'a=rtpmap:96 VP8/90000',
      'a=recvonly',
      '',
    ].join('\r\n');
    return { answerSdp: answer, locationUrl: `${url}/sess-abc123` };
  };

  let deletedLocation = null;
  let deletedBearer = null;
  const whipDelete = async (locationUrl, bearer) => {
    deletedLocation = locationUrl;
    deletedBearer = bearer;
    return true;
  };

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
    whipPost, whipDelete,
  });

  const tap = await mgr.createTap({
    arn: 'arn:whip',
    kinds: ['audio', 'video'],
    destination: { type: 'whip', url: 'https://whip.example:7890/ingest', bearer: 'secret' }
  });

  assert.strictEqual(tap.destination.type, 'whip');
  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.transports.length, 2, 'should have audio + video transports');
  assert.strictEqual(session.whipLocation, 'https://whip.example:7890/ingest/sess-abc123');

  // Offer shape: sendonly, codec-correct, advertises our local ports.
  assert.ok(capturedOffer.includes('a=sendonly'), 'offer should be sendonly');
  assert.ok(capturedOffer.includes('m=audio'), 'offer should have audio m-line');
  assert.ok(capturedOffer.includes('m=video'), 'offer should have video m-line');
  assert.ok(capturedOffer.match(/m=audio (\d+)/)[1] !== '0', 'audio m-line port must be non-zero');
  assert.strictEqual(capturedBearer, 'secret', 'bearer should be forwarded');

  // Transports connected to the remote ip:port from the SDP answer.
  const [audioT, videoT] = session.transports;
  assert.strictEqual(audioT._connectedIp, '198.51.100.1');
  assert.strictEqual(audioT._connectedPort, 50001);
  assert.strictEqual(videoT._connectedIp, '198.51.100.1');
  assert.strictEqual(videoT._connectedPort, 50002);

  // Consumers were resumed (started paused, resumed after connect).
  for (const c of session.consumers) {
    assert.strictEqual(c.paused, false, 'consumer should be resumed');
    assert.strictEqual(c.resumed, true, 'consumer.resume() should have been called');
  }

  // Teardown — manager should DELETE the resource at the Location URL.
  await mgr.deleteTap(tap.tapId);
  assert.strictEqual(deletedLocation, 'https://whip.example:7890/ingest/sess-abc123');
  assert.strictEqual(deletedBearer, 'secret');
}

async function testCreateWhipTapAnswerWithoutLocation() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:whip2': {
      participants: new Map([
        ['part1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  let deleteCalled = false;
  const whipPost = async () => ({
    answerSdp: [
      'v=0', 'o=- 1 0 IN IP4 10.0.0.1', 's=x', 'c=IN IP4 10.0.0.1', 't=0 0',
      'm=audio 40404 RTP/AVP 111', 'a=rtpmap:111 OPUS/48000/2', 'a=recvonly', ''
    ].join('\r\n'),
    locationUrl: null,
  });
  const whipDelete = async () => { deleteCalled = true; return true; };

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
    whipPost, whipDelete,
  });

  const tap = await mgr.createTap({
    arn: 'arn:whip2',
    kinds: ['audio'],
    destination: { type: 'whip', url: 'http://whip.test/ingest' }
  });
  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.whipLocation, null, 'no Location → no resource URL');
  assert.strictEqual(session.transports[0]._connectedIp, '10.0.0.1');

  await mgr.deleteTap(tap.tapId);
  assert.strictEqual(deleteCalled, false, 'WHIP DELETE should not fire when location is null');
}

async function testCreateWhipTapErrorResponse() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:whip3': {
      participants: new Map([
        ['part1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const whipPost = async () => { throw new Error('WHIP endpoint returned 401: unauthorized'); };

  const mgr = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
    whipPost,
  });

  let err;
  try {
    await mgr.createTap({
      arn: 'arn:whip3', kinds: ['audio'],
      destination: { type: 'whip', url: 'http://whip.test/ingest' }
    });
  } catch (e) { err = e; }
  assert.ok(err, 'should reject when WHIP POST fails');
  assert.ok(err.message.includes('401'), 'should surface upstream status');
  assert.strictEqual(mgr.taps.size, 0, 'no tap should remain on failure');
  // Verify the transport we allocated was cleaned up
  assert.strictEqual(transportManager.transports.size, 0, 'transport should be released');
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
  assert.strictEqual(tapsForA[0].tapId, tap1.tapId);

  const tapsForB = mgr.listTaps('arn:b');
  assert.strictEqual(tapsForB.length, 1, 'should list only taps for arn:b');
  assert.strictEqual(tapsForB[0].arn, 'arn:b');
  assert.strictEqual(tapsForB[0].tapId, tap2.tapId);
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

// Webhook-PCM end-to-end: a stub HTTP sink receives the chunked PCM bytes that
// TapManager re-frames from ffmpeg stdout. Asserts both that the bytes arrive
// AND that the metadata headers a downstream Whisper/Deepgram consumer would
// need are set.
async function testWebhookPcmBytesArriveAtSink() {
  const http = require('http');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200); res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/audio`;

  try {
    delete require.cache[require.resolve('../src/taps/TapManager')];
    const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

    const router = new MockRouter();
    const transportManager = mockTransportManager();
    const channelStore = mockChannelStore();
    const roomManager = mockRoomManager({
      'arn:bytes': { participants: new Map([
        ['part1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]
      ]) }
    });
    const meshPipeManager = mockMeshPipeManager([]);
    const redisMesh = mockRedisMesh();

    const mgr = new TapManager({
      router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
      defaultPcmSampleRate: 16000
    });

    const chunkMs = 100;
    const tap = await mgr.createTap({
      arn: 'arn:bytes',
      kinds: ['audio'],
      destination: { type: 'webhook-pcm', url, chunkMs }
    });

    const session = mgr.taps.get(tap.tapId);
    // bytesPerChunk = round(sampleRate * chunkMs/1000) * 2 (mono s16le).
    const bytesPerChunk = Math.round(16000 * (chunkMs / 1000)) * 2;
    session.ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk * 2, 0xab));

    const deadline = Date.now() + 2000;
    while (received.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }

    assert.strictEqual(received.length, 2, `expected 2 POSTs at sink; got ${received.length}`);
    for (const r of received) {
      assert.strictEqual(r.method, 'POST');
      assert.strictEqual(r.body.length, bytesPerChunk, 'each POST is one bytesPerChunk');
      assert.strictEqual(r.headers['x-tap-id'], tap.tapId);
      assert.strictEqual(r.headers['x-channel-arn'], 'arn:bytes');
      assert.strictEqual(r.headers['x-sample-rate'], '16000');
      assert.strictEqual(r.headers['x-encoding'], 'pcm_s16le');
      assert.strictEqual(r.headers['x-channels'], '1');
    }

    await mgr.deleteTap(tap.tapId);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

// Producer churn: a tap is persisted with a live producer, the producer
// disappears (pod restart, publisher reconnect), then reappears. The poller
// driven by restoreFromRedis() must re-arm the tap when the producer is back —
// not before, since restore-without-producer would waste a transport.
async function testProducerChurnReArm() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const producers = new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]);
  const roomManager = mockRoomManager({
    'arn:churn': { participants: new Map([['part1', { producers }]]) }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr1 = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });
  const tap = await mgr1.createTap({
    arn: 'arn:churn',
    kinds: ['audio'],
    destination: { type: 'rtp', target: '198.51.100.50:9100' }
  });
  const originalTapId = tap.tapId;
  assert.strictEqual(mgr1.taps.size, 1);

  // Simulate pod restart with the producer absent.
  producers.delete('prod_audio');
  const mgr2 = new TapManager({
    router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh
  });
  const restoredEmpty = await mgr2.restoreFromRedis();
  assert.strictEqual(restoredEmpty, 0, 'no producers → no taps re-armed');
  assert.strictEqual(mgr2.taps.size, 0);

  const keysAfterEmpty = await redisMesh.client.keys('tap:*');
  assert.strictEqual(keysAfterEmpty.length, 1, 'persisted record must stay in Redis');

  // Producer reconnects — next restore tick re-arms.
  producers.set('prod_audio', { id: 'prod_audio_v2', kind: 'audio' });
  const restoredNow = await mgr2.restoreFromRedis();
  assert.strictEqual(restoredNow, 1, 'producer back → tap re-armed');
  assert.strictEqual(mgr2.taps.size, 1);

  const reArmed = mgr2.listTaps('arn:churn')[0];
  // The id the client got from POST /taps must still work for DELETE.
  assert.strictEqual(reArmed.tapId, originalTapId, 're-armed tap keeps its original id');
  assert.strictEqual(reArmed.createdAt, tap.createdAt, 're-armed tap keeps its original createdAt');
  assert.strictEqual(reArmed.arn, 'arn:churn');
  assert.deepStrictEqual(reArmed.kinds, ['audio']);
  // Still exactly one Redis record, under the original id.
  const keysAfterRearm = await redisMesh.client.keys('tap:*');
  assert.strictEqual(keysAfterRearm.length, 1, 'one record, no phantom left behind');
  assert.ok(keysAfterRearm[0].endsWith(originalTapId), 'remaining record is the original tapId');

  // And deleting by that id tears the restored tap down and unpersists it.
  assert.strictEqual(await mgr2.deleteTap(originalTapId), true);
  assert.strictEqual(mgr2.taps.size, 0);
  assert.strictEqual((await redisMesh.client.keys('tap:*')).length, 0);
}

// ── Wave 8 Stream 8.2 bucket-index tests ─────────────────────────────────────

// Helper: reload TapManager with a specific flag value.
function loadTapManagerWithFlag(bucketEnabled) {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  delete require.cache[require.resolve('../src/config/flags')];
  const orig = process.env.TAP_MANAGER_USE_BUCKET;
  process.env.TAP_MANAGER_USE_BUCKET = bucketEnabled ? 'true' : 'false';
  const TapManager = require('../src/taps/TapManager');
  // Restore env after require so the module snapshot is captured correctly.
  if (orig == null) delete process.env.TAP_MANAGER_USE_BUCKET;
  else process.env.TAP_MANAGER_USE_BUCKET = orig;
  return TapManager;
}

// Test: bucket SET is written when a tap is created.
async function testBucketWriteOnCreate() {
  const TapManager = loadTapManagerWithFlag(true);

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:bucket-create': {
      participants: new Map([
        ['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const tap = await mgr.createTap({
    arn: 'arn:bucket-create', kinds: ['audio'],
    destination: { type: 'rtp', target: '192.0.2.1:5004' }
  });

  // At least one bucket SET should contain the tapId.
  let found = false;
  for (const [k, s] of redisMesh._sets) {
    if (k.startsWith('tap:bucket:') && s.has(tap.tapId)) { found = true; break; }
  }
  assert.ok(found, 'tapId should appear in a tap:bucket:<N> SET after createTap');
}

// Test: bucket SET entry is removed when a tap is deleted.
async function testBucketWriteOnDelete() {
  const TapManager = loadTapManagerWithFlag(true);

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:bucket-del': {
      participants: new Map([
        ['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]
      ])
    }
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const tap = await mgr.createTap({
    arn: 'arn:bucket-del', kinds: ['audio'],
    destination: { type: 'rtp', target: '192.0.2.1:5004' }
  });

  // Confirm it's in a bucket.
  let inBucket = false;
  for (const s of redisMesh._sets.values()) { if (s.has(tap.tapId)) { inBucket = true; break; } }
  assert.ok(inBucket, 'tapId should be in bucket before delete');

  await mgr.deleteTap(tap.tapId);

  // Now it should be gone from all bucket SETs.
  let stillInBucket = false;
  for (const s of redisMesh._sets.values()) { if (s.has(tap.tapId)) { stillInBucket = true; break; } }
  assert.ok(!stillInBucket, 'tapId should be removed from bucket SET after deleteTap');
}

// Test: _listBucket() returns the full active-tap set.
async function testListBucketReturnsAllTaps() {
  const TapManager = loadTapManagerWithFlag(true);

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:lb-a': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
    'arn:lb-b': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
    'arn:lb-c': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });

  await mgr.createTap({ arn: 'arn:lb-a', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5000' } });
  await mgr.createTap({ arn: 'arn:lb-b', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5001' } });
  await mgr.createTap({ arn: 'arn:lb-c', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5002' } });

  // _listBucket() should return records for all 3 taps.
  const recs = await mgr._listBucket();
  assert.strictEqual(recs.length, 3, '_listBucket() should return all 3 persisted taps');
  const arns = new Set(recs.map(r => r.arn));
  assert.ok(arns.has('arn:lb-a') && arns.has('arn:lb-b') && arns.has('arn:lb-c'), 'all ARNs present');
}

// Test: flag-gated branching — listAllFromRedis uses bucket when flag=true, legacy when flag=false.
async function testFlagGatedBranching() {
  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:flag-gate': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  // Create tap with bucket flag ON — populates both HASH and bucket SET.
  const MgrOn = loadTapManagerWithFlag(true);
  const mgrOn = new MgrOn({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const tap = await mgrOn.createTap({
    arn: 'arn:flag-gate', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5000' }
  });

  // Bucket reads work when flag is true.
  const recsOn = await mgrOn.listAllFromRedis();
  assert.strictEqual(recsOn.length, 1, 'flag=true: should read 1 tap via bucket path');

  // Legacy path also works when flag is false (uses KEYS tap:* scan).
  const MgrOff = loadTapManagerWithFlag(false);
  const mgrOff = new MgrOff({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const recsOff = await mgrOff.listAllFromRedis();
  assert.strictEqual(recsOff.length, 1, 'flag=false: should read 1 tap via legacy KEYS path');
  assert.strictEqual(recsOff[0].tapId, tap.tapId);
}

// Test: _listBucket() returns [] when all buckets are empty (no taps).
async function testListBucketEmptyBuckets() {
  const TapManager = loadTapManagerWithFlag(true);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({
    router: new MockRouter(),
    transportManager: mockTransportManager(),
    channelStore: mockChannelStore(),
    roomManager: mockRoomManager({}),
    meshPipeManager: mockMeshPipeManager([]),
    redisMesh,
  });

  const recs = await mgr._listBucket();
  assert.deepStrictEqual(recs, [], '_listBucket() should return [] when no taps exist');
}

// Test: _listBucket() falls back to legacy when sUnion throws.
async function testListBucketFallbackOnSUnionError() {
  const TapManager = loadTapManagerWithFlag(true);

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:fallback': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const tap = await mgr.createTap({
    arn: 'arn:fallback', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5000' }
  });

  // Sabotage sUnion so it throws.
  redisMesh.client.sUnion = async () => { throw new Error('SUNION not supported'); };

  // _listBucket should catch the error and fall through to legacy.
  const recs = await mgr._listBucket();
  assert.strictEqual(recs.length, 1, '_listBucket() should fall back to legacy KEYS when SUNION throws');
  assert.strictEqual(recs[0].tapId, tap.tapId);
}

// Test: ARN filter works correctly on the bucket read path.
async function testListAllFromRedisArnFilterBucketPath() {
  const TapManager = loadTapManagerWithFlag(true);

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager({
    'arn:filter-a': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
    'arn:filter-b': { participants: new Map([['p1', { producers: new Map([['prod_audio', { id: 'prod_audio', kind: 'audio' }]]) }]]) },
  });
  const meshPipeManager = mockMeshPipeManager([]);
  const redisMesh = mockRedisMesh();

  const mgr = new TapManager({ router, transportManager, channelStore, roomManager, meshPipeManager, redisMesh });
  const tapA = await mgr.createTap({ arn: 'arn:filter-a', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5000' } });
  await mgr.createTap({ arn: 'arn:filter-b', kinds: ['audio'], destination: { type: 'rtp', target: '192.0.2.1:5001' } });

  const filtered = await mgr.listAllFromRedis('arn:filter-a');
  assert.strictEqual(filtered.length, 1, 'ARN filter should return only taps for arn:filter-a');
  assert.strictEqual(filtered[0].tapId, tapA.tapId);

  const all = await mgr.listAllFromRedis();
  assert.strictEqual(all.length, 2, 'no ARN filter returns all taps');
}

// ── Per-participant webhook-pcm taps ─────────────────────────────────────────

// Pure-helper tests: desired-set derivation + churn diffing.
async function testDesiredAudioProducersHelper() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');
  const { _desiredAudioProducers } = TapManager;

  // Empty / missing input
  assert.deepStrictEqual(_desiredAudioProducers(null), []);
  assert.deepStrictEqual(_desiredAudioProducers(new Map()), []);

  const participants = new Map([
    ['alice', { producers: new Map([
      ['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }],
      ['prod_video_alice', { id: 'prod_video_alice', kind: 'video' }],
    ]) }],
    ['bob', { producers: new Map([
      ['prod_audio_bob', { id: 'prod_audio_bob', kind: 'audio' }],
    ]) }],
    // Screen-share sub-pid must be excluded even though it has an audio producer.
    ['alice:screen', { producers: new Map([
      ['prod_audio_screen', { id: 'prod_audio_screen', kind: 'audio' }],
    ]) }],
    // Participant with no producers map — must not crash.
    ['ghost', {}],
    // Video-only participant contributes nothing.
    ['carol', { producers: new Map([
      ['prod_video_carol', { id: 'prod_video_carol', kind: 'video' }],
    ]) }],
  ]);

  const desired = _desiredAudioProducers(participants);
  assert.strictEqual(desired.length, 2, 'only non-screen audio producers');
  const byPid = Object.fromEntries(desired.map(d => [d.participantId, d.producerId]));
  assert.strictEqual(byPid['alice'], 'prod_audio_alice');
  assert.strictEqual(byPid['bob'], 'prod_audio_bob');
  assert.ok(!('alice:screen' in byPid), ':screen sub-pid excluded');
}

async function testDiffChildrenHelper() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');
  const { _diffChildren } = TapManager;

  const desired = [
    { producerId: 'p1', participantId: 'alice' },
    { producerId: 'p2', participantId: 'bob' },
  ];

  // Cold start: everything starts, nothing stops.
  let d = _diffChildren([], desired);
  assert.deepStrictEqual(d.toStart.map(x => x.producerId), ['p1', 'p2']);
  assert.deepStrictEqual(d.toStop, []);

  // Converged: no-op (idempotent re-arm).
  d = _diffChildren(['p1', 'p2'], desired);
  assert.deepStrictEqual(d.toStart, []);
  assert.deepStrictEqual(d.toStop, []);

  // Churn both ways: p2 gone, p3 new, p1 stays untouched.
  d = _diffChildren(['p1', 'p2'], [
    { producerId: 'p1', participantId: 'alice' },
    { producerId: 'p3', participantId: 'carol' },
  ]);
  assert.deepStrictEqual(d.toStart.map(x => x.producerId), ['p3']);
  assert.deepStrictEqual(d.toStop, ['p2']);

  // Everyone left.
  d = _diffChildren(['p1'], []);
  assert.deepStrictEqual(d.toStart, []);
  assert.deepStrictEqual(d.toStop, ['p1']);
}

// perParticipant:true → one child pipeline per non-screen audio producer,
// each POSTing with X-Participant-Id / X-Producer-Id headers.
async function testPerParticipantTapCreatesChildPerProducer() {
  const http = require('http');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200); res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/pcm`;

  try {
    delete require.cache[require.resolve('../src/taps/TapManager')];
    const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

    const router = new MockRouter();
    const transportManager = mockTransportManager();
    const roomManager = mockRoomManager({
      'arn:pp': { participants: new Map([
        ['alice', { producers: new Map([['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }]]) }],
        ['bob', { producers: new Map([['prod_audio_bob', { id: 'prod_audio_bob', kind: 'audio' }]]) }],
        ['alice:screen', { producers: new Map([['prod_audio_scr', { id: 'prod_audio_scr', kind: 'audio' }]]) }],
      ]) }
    });
    const mgr = new TapManager({
      router, transportManager, channelStore: mockChannelStore(),
      roomManager, meshPipeManager: mockMeshPipeManager([]), redisMesh: mockRedisMesh(),
    });

    const chunkMs = 100;
    const tap = await mgr.createTap({
      arn: 'arn:pp', kinds: ['audio'],
      destination: { type: 'webhook-pcm', url, chunkMs, perParticipant: true }
    });

    const session = mgr.taps.get(tap.tapId);
    assert.ok(session.perParticipant, 'session flagged perParticipant');
    assert.strictEqual(session.children.size, 2, 'one child per non-screen audio producer');
    assert.ok(session.children.has('prod_audio_alice'));
    assert.ok(session.children.has('prod_audio_bob'));
    assert.ok(!session.children.has('prod_audio_scr'), ':screen producer must not get a child');

    // Each child owns its own transport + ffmpeg + SDP file.
    for (const child of session.children.values()) {
      assert.strictEqual(child.transports.length, 1);
      assert.ok(child.ffmpegProc && !child.ffmpegProc.killed);
      assert.ok(fs.existsSync(child.sdpPath), 'child SDP file exists');
      assert.ok(transportManager.transports.has(child.transports[0].id));
    }

    // Emit one chunk of PCM from alice's ffmpeg → sink receives it with the
    // per-participant headers.
    const bytesPerChunk = Math.round(16000 * (chunkMs / 1000)) * 2;
    session.children.get('prod_audio_alice').ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk, 0x11));
    session.children.get('prod_audio_bob').ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk, 0x22));

    const deadline = Date.now() + 2000;
    while (received.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.strictEqual(received.length, 2, `expected 2 POSTs; got ${received.length}`);
    const byParticipant = Object.fromEntries(received.map(r => [r.headers['x-participant-id'], r]));
    assert.ok(byParticipant['alice'], 'alice POST arrived');
    assert.ok(byParticipant['bob'], 'bob POST arrived');
    assert.strictEqual(byParticipant['alice'].headers['x-producer-id'], 'prod_audio_alice');
    assert.strictEqual(byParticipant['bob'].headers['x-producer-id'], 'prod_audio_bob');
    for (const r of received) {
      assert.strictEqual(r.headers['x-tap-id'], tap.tapId);
      assert.strictEqual(r.headers['x-channel-arn'], 'arn:pp');
      assert.strictEqual(r.headers['x-sample-rate'], '16000');
      assert.strictEqual(r.headers['x-encoding'], 'pcm_s16le');
      assert.strictEqual(r.body.length, bytesPerChunk);
    }

    await mgr.deleteTap(tap.tapId);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

// Churn convergence via the existing poller entrypoint (restoreFromRedis):
// new producer → child started; producer gone → child stopped; re-arm idempotent.
async function testPerParticipantChurnConverges() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const participants = new Map([
    ['alice', { producers: new Map([['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }]]) }],
  ]);
  const roomManager = mockRoomManager({ 'arn:churn-pp': { participants } });
  const mgr = new TapManager({
    router, transportManager, channelStore: mockChannelStore(),
    roomManager, meshPipeManager: mockMeshPipeManager([]), redisMesh: mockRedisMesh(),
  });

  const tap = await mgr.createTap({
    arn: 'arn:churn-pp', kinds: ['audio'],
    destination: { type: 'webhook-pcm', url: 'http://sink.example/pcm', perParticipant: true }
  });
  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.children.size, 1);
  const aliceChild = session.children.get('prod_audio_alice');

  // Idempotent: converge with no churn leaves the child untouched.
  await mgr.restoreFromRedis();
  assert.strictEqual(session.children.size, 1);
  assert.strictEqual(session.children.get('prod_audio_alice'), aliceChild, 'live child not restarted');

  // Bob joins → next poll tick starts his child.
  participants.set('bob', { producers: new Map([['prod_audio_bob', { id: 'prod_audio_bob', kind: 'audio' }]]) });
  await mgr.restoreFromRedis();
  assert.strictEqual(session.children.size, 2, 'new producer converged in');
  assert.ok(session.children.has('prod_audio_bob'));
  assert.strictEqual(session.children.get('prod_audio_alice'), aliceChild, 'existing child untouched by re-arm');

  // Alice leaves → her child is torn down (ffmpeg killed, transport freed, SDP gone).
  participants.delete('alice');
  await mgr.restoreFromRedis();
  assert.strictEqual(session.children.size, 1, 'departed producer converged out');
  assert.ok(!session.children.has('prod_audio_alice'));
  assert.ok(aliceChild.ffmpegProc.killed, 'dead child ffmpeg killed');
  assert.ok(aliceChild.consumers[0].closed, 'dead child consumer closed');
  assert.ok(!transportManager.transports.has(aliceChild.transports[0].id), 'dead child transport unregistered');
  assert.ok(!fs.existsSync(aliceChild.sdpPath), 'dead child SDP file removed');

  // A child whose ffmpeg died while its producer is still live gets restarted.
  const bobChild = session.children.get('prod_audio_bob');
  bobChild.ffmpegProc.kill('SIGKILL');
  await mgr.restoreFromRedis();
  const bobChild2 = session.children.get('prod_audio_bob');
  assert.ok(bobChild2, 'bob child re-armed after ffmpeg death');
  assert.notStrictEqual(bobChild2, bobChild, 'fresh pipeline object');
  assert.ok(!bobChild2.ffmpegProc.killed, 'fresh ffmpeg running');

  await mgr.deleteTap(tap.tapId);
}

// DELETE tears down every child; Redis record round-trips perParticipant and
// restore re-derives children from live producers (no per-child persistence).
async function testPerParticipantDeleteAndRestore() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

  const router = new MockRouter();
  const transportManager = mockTransportManager();
  const participants = new Map([
    ['alice', { producers: new Map([['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }]]) }],
    ['bob', { producers: new Map([['prod_audio_bob', { id: 'prod_audio_bob', kind: 'audio' }]]) }],
  ]);
  const roomManager = mockRoomManager({ 'arn:pp-persist': { participants } });
  const redisMesh = mockRedisMesh();
  const mgr = new TapManager({
    router, transportManager, channelStore: mockChannelStore(),
    roomManager, meshPipeManager: mockMeshPipeManager([]), redisMesh,
  });

  const tap = await mgr.createTap({
    arn: 'arn:pp-persist', kinds: ['audio'],
    destination: { type: 'webhook-pcm', url: 'http://sink.example/pcm', chunkMs: 200, perParticipant: true }
  });

  // Redis round-trip: persisted destination keeps the perParticipant flag,
  // and NO per-child state is persisted.
  const data = await redisMesh.client.hGetAll(`tap:${tap.tapId}`);
  const dest = JSON.parse(data.destination);
  assert.strictEqual(dest.perParticipant, true, 'perParticipant flag persisted');
  assert.strictEqual(dest.type, 'webhook-pcm');
  assert.ok(!('children' in dest), 'no per-child state in Redis');
  assert.ok(!data.children, 'no children field on the HASH');

  // DELETE tears down every child.
  const session = mgr.taps.get(tap.tapId);
  const children = [...session.children.values()];
  assert.strictEqual(children.length, 2);
  await mgr.deleteTap(tap.tapId);
  for (const child of children) {
    assert.ok(child.ffmpegProc.killed, 'child ffmpeg killed on tap DELETE');
    assert.ok(child.consumers[0].closed, 'child consumer closed on tap DELETE');
    assert.ok(!transportManager.transports.has(child.transports[0].id), 'child transport unregistered');
    assert.ok(!fs.existsSync(child.sdpPath), 'child SDP removed');
  }
  assert.strictEqual(transportManager.transports.size, 0, 'no transports leaked');

  // Boot-restore: re-persist a record (simulating a pod that died before
  // DELETE), then a fresh manager re-derives children from live producers.
  await mgr._persist({
    tapId: 'tap_restore_pp', arn: 'arn:pp-persist', kinds: ['audio'],
    destination: { type: 'webhook-pcm', url: 'http://sink.example/pcm', chunkMs: 200, perParticipant: true },
    transcode: null, createdAt: new Date().toISOString(),
  });
  const mgr2 = new TapManager({
    router, transportManager, channelStore: mockChannelStore(),
    roomManager, meshPipeManager: mockMeshPipeManager([]), redisMesh,
  });
  const restored = await mgr2.restoreFromRedis();
  assert.strictEqual(restored, 1, 'perParticipant tap restored from Redis');
  const restoredSession = [...mgr2.taps.values()][0];
  assert.ok(restoredSession.destination.perParticipant, 'restored destination keeps flag');
  assert.strictEqual(restoredSession.children.size, 2, 'children re-derived from live producers');
  await mgr2.stopAll();
}

// NO_PRODUCERS when the channel has only screen-audio (or nothing).
async function testPerParticipantNoProducers() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

  const roomManager = mockRoomManager({
    'arn:pp-empty': { participants: new Map([
      ['alice:screen', { producers: new Map([['prod_audio_scr', { id: 'prod_audio_scr', kind: 'audio' }]]) }],
    ]) }
  });
  const mgr = new TapManager({
    router: new MockRouter(), transportManager: mockTransportManager(),
    channelStore: mockChannelStore(), roomManager,
    meshPipeManager: mockMeshPipeManager([]), redisMesh: mockRedisMesh(),
  });

  let code = null;
  try {
    await mgr.createTap({
      arn: 'arn:pp-empty', kinds: ['audio'],
      destination: { type: 'webhook-pcm', url: 'http://sink.example/pcm', perParticipant: true }
    });
  } catch (err) { code = err.code; }
  assert.strictEqual(code, 'NO_PRODUCERS', 'screen-only audio → NO_PRODUCERS');
}

// Mesh-piped audio producers from remote pods participate in the desired set.
async function testPerParticipantIncludesMeshPipedProducers() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));

  const roomManager = mockRoomManager({
    'arn:pp-mesh': { participants: new Map([
      ['alice', { producers: new Map([['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }]]) }],
    ]) }
  });
  const meshPipeManager = mockMeshPipeManager([
    ['piped_audio_bob', { roomId: 'arn:pp-mesh', kind: 'audio', participantId: 'bob' }],
    ['piped_audio_scr', { roomId: 'arn:pp-mesh', kind: 'audio', participantId: 'carol:screen' }],
    ['piped_video_bob', { roomId: 'arn:pp-mesh', kind: 'video', participantId: 'bob' }],
    ['piped_other_room', { roomId: 'arn:other', kind: 'audio', participantId: 'dave' }],
  ]);
  const mgr = new TapManager({
    router: new MockRouter(), transportManager: mockTransportManager(),
    channelStore: mockChannelStore(), roomManager, meshPipeManager,
    redisMesh: mockRedisMesh(),
  });

  const tap = await mgr.createTap({
    arn: 'arn:pp-mesh', kinds: ['audio'],
    destination: { type: 'webhook-pcm', url: 'http://sink.example/pcm', perParticipant: true }
  });
  const session = mgr.taps.get(tap.tapId);
  assert.strictEqual(session.children.size, 2, 'local alice + piped bob');
  assert.ok(session.children.has('prod_audio_alice'));
  assert.ok(session.children.has('piped_audio_bob'));
  assert.strictEqual(session.children.get('piped_audio_bob').participantId, 'bob');
  await mgr.deleteTap(tap.tapId);
}

// Live-captions shared secret: X-Live-Captions-Secret goes only to the
// configured LIVE_CAPTIONS_ORIGIN, on both the mixed and the per-participant
// PCM paths, and never into the tap record (memory, listTaps, Redis).
async function testLiveCaptionsSecretOnlyToConfiguredOrigin() {
  const http = require('http');
  const SECRET = 'captions-secret-value';
  function sink() {
    const received = [];
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => { received.push(req.headers); res.writeHead(200); res.end(); });
    });
    return { server, received };
  }
  const captions = sink();
  const other = sink();
  await new Promise(resolve => captions.server.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => other.server.listen(0, '127.0.0.1', resolve));
  const captionsUrl = `http://127.0.0.1:${captions.server.address().port}/pcm`;
  const otherUrl = `http://127.0.0.1:${other.server.address().port}/pcm`;

  const prevSecret = process.env.LIVE_CAPTIONS_SHARED_SECRET;
  const prevOrigin = process.env.LIVE_CAPTIONS_ORIGIN;
  process.env.LIVE_CAPTIONS_SHARED_SECRET = SECRET;
  // Trailing slash + upper-case host: compared as a normalised origin.
  process.env.LIVE_CAPTIONS_ORIGIN = `HTTP://127.0.0.1:${captions.server.address().port}/`;
  try {
    delete require.cache[require.resolve('../src/taps/TapManager')];
    const TapManager = withMocks({ spawn: mockSpawn }, () => require('../src/taps/TapManager'));
    const redisMesh = mockRedisMesh();
    const mgr = new TapManager({
      router: new MockRouter(), transportManager: mockTransportManager(), channelStore: mockChannelStore(),
      roomManager: mockRoomManager({
        'arn:cap': { participants: new Map([
          ['alice', { producers: new Map([['prod_audio_alice', { id: 'prod_audio_alice', kind: 'audio' }]]) }],
        ]) }
      }),
      meshPipeManager: mockMeshPipeManager([]), redisMesh, defaultPcmSampleRate: 16000,
    });
    const chunkMs = 100;
    const bytesPerChunk = Math.round(16000 * (chunkMs / 1000)) * 2;

    const toCaptions = await mgr.createTap({ arn: 'arn:cap', kinds: ['audio'],
      destination: { type: 'webhook-pcm', url: captionsUrl, chunkMs } });
    const toOther = await mgr.createTap({ arn: 'arn:cap', kinds: ['audio'],
      destination: { type: 'webhook-pcm', url: otherUrl, chunkMs } });
    const perPart = await mgr.createTap({ arn: 'arn:cap', kinds: ['audio'],
      destination: { type: 'webhook-pcm', url: captionsUrl, chunkMs, perParticipant: true } });

    mgr.taps.get(toCaptions.tapId).ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk, 1));
    mgr.taps.get(toOther.tapId).ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk, 2));
    mgr.taps.get(perPart.tapId).children.get('prod_audio_alice').ffmpegProc.stdout.emit('data', Buffer.alloc(bytesPerChunk, 3));

    const deadline = Date.now() + 2000;
    while ((captions.received.length < 2 || other.received.length < 1) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.strictEqual(captions.received.length, 2, 'mixed + per-participant POSTs reach the captions sink');
    for (const h of captions.received) {
      assert.strictEqual(h['x-live-captions-secret'], SECRET, 'secret sent to the configured origin');
    }
    assert.strictEqual(other.received.length, 1);
    assert.strictEqual(other.received[0]['x-live-captions-secret'], undefined, 'secret never sent to another origin');

    // The secret is never part of tap state.
    const serialised = JSON.stringify([
      mgr.listTaps('arn:cap'),
      [...redisMesh._store.values()],
      toCaptions, toOther, perPart,
    ]);
    assert.ok(!serialised.includes(SECRET), 'secret absent from listTaps / Redis records / createTap result');

    for (const t of [toCaptions, toOther, perPart]) await mgr.deleteTap(t.tapId);
  } finally {
    if (prevSecret === undefined) delete process.env.LIVE_CAPTIONS_SHARED_SECRET; else process.env.LIVE_CAPTIONS_SHARED_SECRET = prevSecret;
    if (prevOrigin === undefined) delete process.env.LIVE_CAPTIONS_ORIGIN; else process.env.LIVE_CAPTIONS_ORIGIN = prevOrigin;
    await new Promise(resolve => captions.server.close(resolve));
    await new Promise(resolve => other.server.close(resolve));
  }
}

// Origin matching for the captions secret: scheme + host + port, default
// ports normalised; nothing is sent unless both env vars are set.
async function testLiveCaptionsOriginMatching() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const { _liveCaptionsHeaders: headersFor } = require('../src/taps/TapManager');
  const prevSecret = process.env.LIVE_CAPTIONS_SHARED_SECRET;
  const prevOrigin = process.env.LIVE_CAPTIONS_ORIGIN;
  try {
    process.env.LIVE_CAPTIONS_SHARED_SECRET = 's3';
    process.env.LIVE_CAPTIONS_ORIGIN = 'http://captions.local';
    assert.deepStrictEqual(headersFor('http://captions.local:80/pcm'), { 'X-Live-Captions-Secret': 's3' });
    assert.deepStrictEqual(headersFor('http://CAPTIONS.local/pcm?x=1'), { 'X-Live-Captions-Secret': 's3' });
    for (const url of [
      'https://captions.local/pcm',           // scheme differs
      'http://captions.local:3915/pcm',       // port differs
      'http://captions.local.evil.com/pcm',   // suffix host
      'http://evil.com/captions.local/pcm',   // path, not host
      'not a url',
    ]) {
      assert.deepStrictEqual(headersFor(url), {}, url);
    }
    process.env.LIVE_CAPTIONS_ORIGIN = 'https://captions.local:443';
    assert.deepStrictEqual(headersFor('https://captions.local/pcm'), { 'X-Live-Captions-Secret': 's3' });
    delete process.env.LIVE_CAPTIONS_ORIGIN;
    assert.deepStrictEqual(headersFor('https://captions.local/pcm'), {}, 'no origin configured → nothing sent');
    process.env.LIVE_CAPTIONS_ORIGIN = 'https://captions.local';
    delete process.env.LIVE_CAPTIONS_SHARED_SECRET;
    assert.deepStrictEqual(headersFor('https://captions.local/pcm'), {}, 'no secret configured → nothing sent');
  } finally {
    if (prevSecret === undefined) delete process.env.LIVE_CAPTIONS_SHARED_SECRET; else process.env.LIVE_CAPTIONS_SHARED_SECRET = prevSecret;
    if (prevOrigin === undefined) delete process.env.LIVE_CAPTIONS_ORIGIN; else process.env.LIVE_CAPTIONS_ORIGIN = prevOrigin;
  }
}

// D-11: who made a tap survives Redis and a restore; a missing or unknown
// value reads as 'operator', so DELETE fails closed for old records.
async function testCreatedByRoundTrip() {
  delete require.cache[require.resolve('../src/taps/TapManager')];
  const TapManager = require('../src/taps/TapManager');
  const mgr = new TapManager({
    router: new MockRouter(), transportManager: mockTransportManager(), channelStore: mockChannelStore(),
    roomManager: mockRoomManager({}), meshPipeManager: mockMeshPipeManager([]), redisMesh: mockRedisMesh(),
  });
  const base = { tapId: 'tap_x', arn: 'arn:x', kinds: ['audio'], destination: { type: 'rtp', target: 'h:1' }, transcode: null, createdAt: 't' };
  const dec = (rec) => mgr._decodeRedis(mgr._encodeRedis(rec)).createdBy;
  assert.strictEqual(dec({ ...base, createdBy: 'channel' }), 'channel');
  assert.strictEqual(dec({ ...base, createdBy: 'operator' }), 'operator');
  assert.strictEqual(dec(base), 'operator', 'no createdBy reads as operator');
  assert.strictEqual(mgr._decodeRedis({ ...mgr._encodeRedis(base), createdBy: 'bogus' }).createdBy, 'operator');
  assert.strictEqual(mgr._recordOf({ ...base }).createdBy, 'operator');
}

async function main() {
  console.log('\n=== TapManager tests (hub#490, self-driven) ===');
  const results = [];
  results.push(await runTest('createTap RTP destination', testCreateRtpTap));
  results.push(await runTest('createTap webhook-PCM destination', testCreateWebhookPcmTap));
  results.push(await runTest('createTap WHIP destination', testCreateWhipTap));
  results.push(await runTest('createTap WHIP answer without Location', testCreateWhipTapAnswerWithoutLocation));
  results.push(await runTest('createTap WHIP endpoint rejects offer', testCreateWhipTapErrorResponse));
  results.push(await runTest('deleteTap cleanup (transports, consumers, ffmpeg)', testDeleteTapCleanup));
  results.push(await runTest('listTaps filtering by arn', testListTaps));
  results.push(await runTest('NO_PRODUCERS error when channel empty', testNoProducersError));
  results.push(await runTest('Redis persist and restore lifecycle', testRedisPersistAndRestore));
  results.push(await runTest('createdBy round-trips through Redis; missing fails closed', testCreatedByRoundTrip));
  results.push(await runTest('findProducersForChannel discovers mesh piped producers', testFindProducersForChannelMeshPipe));
  results.push(await runTest('webhook-PCM bytes arrive at stub HTTP sink', testWebhookPcmBytesArriveAtSink));
  results.push(await runTest('tap re-armed after producer churn', testProducerChurnReArm));

  // Wave 8 Stream 8.2 — bucket-index tests
  results.push(await runTest('bucket SET written on tap create', testBucketWriteOnCreate));
  results.push(await runTest('bucket SET cleared on tap delete', testBucketWriteOnDelete));
  results.push(await runTest('_listBucket() returns full active-tap set', testListBucketReturnsAllTaps));
  results.push(await runTest('flag-gated branching (bucket vs legacy read)', testFlagGatedBranching));
  results.push(await runTest('_listBucket() returns [] when all buckets empty', testListBucketEmptyBuckets));
  results.push(await runTest('_listBucket() falls back to legacy on SUNION error', testListBucketFallbackOnSUnionError));
  results.push(await runTest('listAllFromRedis() ARN filter on bucket path', testListAllFromRedisArnFilterBucketPath));

  // Per-participant webhook-pcm taps
  results.push(await runTest('_desiredAudioProducers excludes :screen + non-audio', testDesiredAudioProducersHelper));
  results.push(await runTest('_diffChildren start/stop/no-op diffing', testDiffChildrenHelper));
  results.push(await runTest('perParticipant tap: one child per producer + headers', testPerParticipantTapCreatesChildPerProducer));
  results.push(await runTest('perParticipant tap: churn poller converges children', testPerParticipantChurnConverges));
  results.push(await runTest('perParticipant tap: DELETE + Redis round-trip/restore', testPerParticipantDeleteAndRestore));
  results.push(await runTest('perParticipant tap: NO_PRODUCERS when screen-only', testPerParticipantNoProducers));
  results.push(await runTest('perParticipant tap: mesh-piped producers included', testPerParticipantIncludesMeshPipedProducers));

  // Live-captions shared secret
  results.push(await runTest('captions secret sent only to LIVE_CAPTIONS_ORIGIN, never stored', testLiveCaptionsSecretOnlyToConfiguredOrigin));
  results.push(await runTest('captions secret origin matching', testLiveCaptionsOriginMatching));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
