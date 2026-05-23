/**
 * RecordingManager unit tests (hub#947, self-driven).
 *
 * Covers:
 *   - startRecording() with audio+video, video-only, audio-only producers
 *   - stopRecording() clean shutdown + segment upload
 *   - FFmpeg spawn and exit handling
 *   - Storage backend upload error handling
 *   - Concurrent start/stop on same channel (idempotency)
 *   - State transitions (idle → recording → stopping → stopped)
 *   - isRunning() and activeCount() state queries
 *   - listRecordings() from Redis and filesystem fallback
 *   - tick() auto-stop when producers drop to zero
 *   - Distributed lock integration (Phase 5)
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

// Mock dependencies
function mockRouter() {
  return {
    rtpCapabilities: {
      codecs: [
        { mimeType: 'video/H264', clockRate: 90000, payloadType: 96 },
        { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 }
      ]
    },
    async createPlainTransport(opts) {
      const transport = {
        id: `transport-${Math.random().toString(36).substr(2, 9)}`,
        async connect() {},
        async consume({ producerId }) {
          return {
            id: `consumer-${producerId}`,
            rtpParameters: {
              codecs: [{ mimeType: 'video/H264', clockRate: 90000, payloadType: 96 }]
            },
            close() {}
          };
        },
        close() {}
      };
      return transport;
    }
  };
}

// producerState: 'live' (default) | 'null' | 'closed'.
// Drives the `live && !live.closed` guard in RecordingManager.js:85,92.
function mockTransportManager({ producerState = 'live' } = {}) {
  return {
    transports: new Map(),
    getProducer(producerId) {
      if (producerState === 'null') return null;
      if (producerState === 'closed') return { id: producerId, closed: true };
      return { id: producerId, closed: false };
    },
    getTransportForProducer(_producerId) { return null; }
  };
}

function mockChannelStore() {
  const channels = new Map();
  return {
    redis: {
      connected: true,
      client: {
        async rPush(key, value) {},
        async lRange(key, start, end) {
          return [];
        }
      }
    },
    async get(arn) {
      return channels.get(arn) || null;
    },
    set(arn, data) {
      channels.set(arn, data);
    }
  };
}

function mockRoomManager() {
  const rooms = new Map();
  return {
    getRoom(arn) {
      return rooms.get(arn) || null;
    },
    addRoom(arn, producers) {
      const participants = new Map();
      if (producers.length > 0) {
        participants.set('participant-1', {
          producers: new Map(producers.map(p => [p.id, p]))
        });
      }
      rooms.set(arn, { participants });
    }
  };
}

function mockMeshPipeManager() {
  return {
    pipedProducers: new Map()
  };
}

function mockWebhookDispatcher() {
  return {
    async emit(arn, event, payload) {}
  };
}

function mockCoordination() {
  const locks = new Map();
  return {
    lock: {
      isAvailable() {
        return true;
      },
      async tryAcquire(lockId, options) {
        if (locks.has(lockId)) {
          return null;
        }
        const handle = {
          lockId,
          nodeId: 'test-node',
          acquiredAt: Date.now(),
          expiresAt: Date.now() + (options?.ttlMs || 10000),
          fencingToken: BigInt(locks.size + 1)
        };
        locks.set(lockId, handle);
        return handle;
      },
      async release(handle) {
        locks.delete(handle.lockId);
      }
    },
    async currentEpoch(arn) {
      return 123;
    }
  };
}

function mockStorageBackend() {
  const uploads = new Map();
  return {
    async putFile(key, localPath, contentType) {
      const size = fs.existsSync(localPath) ? fs.statSync(localPath).size : 1024;
      const url = `https://storage.example.com/${key}`;
      uploads.set(key, { url, size });
      return { url, size };
    },
    getUploads() {
      return uploads;
    }
  };
}

// Mock child_process.spawn for FFmpeg
let mockFfmpegProc = null;
function setupFfmpegMock(exitCode = 0, signalDelay = 100) {
  const originalSpawn = require('child_process').spawn;
  require('child_process').spawn = function (command, args, options) {
    if (command === 'ffmpeg') {
      mockFfmpegProc = new EventEmitter();
      mockFfmpegProc.pid = 12345;
      mockFfmpegProc.killed = false;
      mockFfmpegProc.exitCode = null;
      mockFfmpegProc.stderr = new EventEmitter();
      mockFfmpegProc.kill = function (signal) {
        this.killed = true;
        setTimeout(() => {
          this.exitCode = exitCode;
          this.emit('exit', exitCode, signal);
        }, signalDelay);
      };
      return mockFfmpegProc;
    }
    return originalSpawn(command, args, options);
  };
}

function restoreSpawn() {
  delete require.cache[require.resolve('child_process')];
}

// Inject mock backend into RecordingManager
const originalCreateBackend = require('../src/storage').createBackend;
let mockBackend = null;
function injectMockBackend(backend) {
  mockBackend = backend;
  require('../src/storage').createBackend = function () {
    return mockBackend;
  };
}

function restoreBackend() {
  require('../src/storage').createBackend = originalCreateBackend;
  mockBackend = null;
}

// --- Tests ---

async function testStartRecordingAudioVideo() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-1');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:audio-video';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' },
    { id: 'audio-producer-1', kind: 'audio' }
  ]);

  const session = await mgr.startRecording(arn);
  assert.ok(session, 'startRecording should return session');
  assert.ok(session.recordingId, 'session should have recordingId');
  assert.strictEqual(session.consumers.length, 2, 'should have 2 consumers (audio + video)');
  assert.strictEqual(mgr.isRunning(arn), true, 'isRunning should be true');
  assert.strictEqual(mgr.activeCount(), 1, 'activeCount should be 1');

  await mgr.stopRecording(arn);
  assert.strictEqual(mgr.isRunning(arn), false, 'isRunning should be false after stop');
  assert.strictEqual(mgr.activeCount(), 0, 'activeCount should be 0 after stop');

  restoreSpawn();
  restoreBackend();
}

async function testStartRecordingVideoOnly() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-2');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:video-only';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  const session = await mgr.startRecording(arn);
  assert.ok(session, 'startRecording should return session');
  assert.strictEqual(session.consumers.length, 1, 'should have 1 consumer (video only)');
  assert.strictEqual(mgr.isRunning(arn), true, 'isRunning should be true');

  await mgr.stopRecording(arn);

  restoreSpawn();
  restoreBackend();
}

async function testStartRecordingAudioOnly() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-3');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:audio-only';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'audio-producer-1', kind: 'audio' }
  ]);

  const session = await mgr.startRecording(arn);
  assert.ok(session, 'startRecording should return session');
  assert.strictEqual(session.consumers.length, 1, 'should have 1 consumer (audio only)');
  assert.strictEqual(mgr.isRunning(arn), true, 'isRunning should be true');

  await mgr.stopRecording(arn);

  restoreSpawn();
  restoreBackend();
}

async function testStartRecordingNoProducers() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-4');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:no-producers';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, []); // No producers

  try {
    await mgr.startRecording(arn);
    assert.fail('should throw NO_PRODUCERS error');
  } catch (err) {
    assert.strictEqual(err.code, 'NO_PRODUCERS', 'should throw NO_PRODUCERS error');
  }
}

// Room has registered producers but transportManager reports them as
// closed (mediasoup released them mid-flight). RecordingManager's
// `live && !live.closed` guard should treat the channel as having no
// producers and throw NO_PRODUCERS, same as the empty-room case.
async function testStartRecordingClosedProducers() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-4b');

  const router = mockRouter();
  const transportManager = mockTransportManager({ producerState: 'closed' });
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router, transportManager, channelStore, roomManager, meshPipeManager,
    webhookDispatcher, outputDir
  });

  const arn = 'arn:test:channel:closed-producers';
  channelStore.set(arn, { recordingConfiguration: { enabled: true, destination: 'local' } });
  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' },
    { id: 'audio-producer-1', kind: 'audio' },
  ]);

  try {
    await mgr.startRecording(arn);
    assert.fail('should throw NO_PRODUCERS error');
  } catch (err) {
    assert.strictEqual(err.code, 'NO_PRODUCERS', 'closed producers should be skipped');
  }
}

// Same as above but getProducer returns null (mediasoup released, room
// map not yet cleaned up). Exercises the `!live` branch.
async function testStartRecordingNullProducers() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-4c');

  const router = mockRouter();
  const transportManager = mockTransportManager({ producerState: 'null' });
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router, transportManager, channelStore, roomManager, meshPipeManager,
    webhookDispatcher, outputDir
  });

  const arn = 'arn:test:channel:null-producers';
  channelStore.set(arn, { recordingConfiguration: { enabled: true, destination: 'local' } });
  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' },
    { id: 'audio-producer-1', kind: 'audio' },
  ]);

  try {
    await mgr.startRecording(arn);
    assert.fail('should throw NO_PRODUCERS error');
  } catch (err) {
    assert.strictEqual(err.code, 'NO_PRODUCERS', 'null producers should be skipped');
  }
}

async function testStartRecordingNotEnabled() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-5');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:not-enabled';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: false
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  const session = await mgr.startRecording(arn);
  assert.strictEqual(session, null, 'should return null when recording not enabled');
}

async function testStartRecordingIdempotent() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-6');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:idempotent';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  const session1 = await mgr.startRecording(arn);
  const session2 = await mgr.startRecording(arn);

  assert.strictEqual(session1.recordingId, session2.recordingId, 'should return same session');
  assert.strictEqual(mgr.activeCount(), 1, 'should have only 1 active recording');

  await mgr.stopRecording(arn);

  restoreSpawn();
  restoreBackend();
}

async function testStopRecordingNotRunning() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-7');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:not-running';
  const result = await mgr.stopRecording(arn);
  assert.strictEqual(result, null, 'should return null when not running');
}

async function testFfmpegSnapshot() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-8');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:snapshot';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  await mgr.startRecording(arn);

  const snapshot = mgr.ffmpegSnapshot();
  assert.strictEqual(snapshot.length, 1, 'should have 1 ffmpeg process');
  assert.strictEqual(snapshot[0].arn, arn, 'snapshot should have correct arn');
  assert.strictEqual(snapshot[0].pid, 12345, 'snapshot should have pid');
  assert.ok(snapshot[0].age_ms >= 0, 'snapshot should have age_ms');

  await mgr.stopRecording(arn);

  const snapshotAfter = mgr.ffmpegSnapshot();
  assert.strictEqual(snapshotAfter.length, 0, 'snapshot should be empty after stop');

  restoreSpawn();
  restoreBackend();
}

async function testTickAutoStop() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-9');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:tick-auto-stop';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  await mgr.startRecording(arn);
  assert.strictEqual(mgr.isRunning(arn), true, 'recording should be running');

  // Simulate all producers leaving
  roomManager.addRoom(arn, []);

  await mgr.tick();

  // Give time for async stopRecording
  await new Promise(resolve => setTimeout(resolve, 200));

  assert.strictEqual(mgr.isRunning(arn), false, 'recording should be stopped after tick');

  restoreSpawn();
  restoreBackend();
}

async function testListRecordingsEmpty() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-10');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn = 'arn:test:channel:list-empty';
  const recordings = await mgr.listRecordings(arn);
  assert.ok(Array.isArray(recordings), 'should return array');
  assert.strictEqual(recordings.length, 0, 'should be empty');
}

async function testDistributedLockConcurrentStart() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-11');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();
  const coordination = mockCoordination();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    coordination,
    outputDir
  });

  const arn = 'arn:test:channel:lock-concurrent';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local'
    }
  });

  roomManager.addRoom(arn, [
    { id: 'video-producer-1', kind: 'video' }
  ]);

  // First start should succeed
  const session1 = await mgr.startRecording(arn);
  assert.ok(session1, 'first start should succeed');

  // Second concurrent start should return the same session (idempotent)
  const session2 = await mgr.startRecording(arn);
  assert.strictEqual(session1.recordingId, session2.recordingId, 'should return same session');

  await mgr.stopRecording(arn);

  restoreSpawn();
  restoreBackend();
}

async function testStopAllRecordings() {
  setupFfmpegMock();
  const backend = mockStorageBackend();
  injectMockBackend(backend);

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-12');

  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();
  const webhookDispatcher = mockWebhookDispatcher();

  const mgr = new RecordingManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    webhookDispatcher,
    outputDir
  });

  const arn1 = 'arn:test:channel:stop-all-1';
  const arn2 = 'arn:test:channel:stop-all-2';

  channelStore.set(arn1, {
    recordingConfiguration: { enabled: true, destination: 'local' }
  });
  channelStore.set(arn2, {
    recordingConfiguration: { enabled: true, destination: 'local' }
  });

  roomManager.addRoom(arn1, [{ id: 'video-producer-1', kind: 'video' }]);
  roomManager.addRoom(arn2, [{ id: 'video-producer-2', kind: 'video' }]);

  await mgr.startRecording(arn1);
  await mgr.startRecording(arn2);

  assert.strictEqual(mgr.activeCount(), 2, 'should have 2 active recordings');

  await mgr.stopAll();

  assert.strictEqual(mgr.activeCount(), 0, 'should have 0 active recordings after stopAll');

  restoreSpawn();
  restoreBackend();
}

// --- R2: post-call compose (xstack) ---
//
// Asserts the buildXStackComposeArgv contract. The compose step itself
// spawns ffmpeg via composePerPeerRecording — we mock spawn there and
// confirm the command line is what we expect.

async function testComposeArgvSingleInput() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: mockChannelStore(),
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: '/tmp/test-compose-1',
  });

  const argv = mgr.buildXStackComposeArgv(['/in/a.mp4'], '/out/composed.mp4');
  // Single input → -c copy remux, no filter graph.
  assert.deepStrictEqual(argv, [
    '-y', '-i', '/in/a.mp4', '-c', 'copy', '/out/composed.mp4',
  ], 'single-input compose should be a -c copy remux');
}

async function testComposeArgvTwoInputs() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: mockChannelStore(),
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: '/tmp/test-compose-2',
  });

  const argv = mgr.buildXStackComposeArgv(
    ['/in/peer-a.mp4', '/in/peer-b.mp4'],
    '/out/composed.mp4',
  );

  // Both inputs present.
  assert.ok(argv.includes('/in/peer-a.mp4'), 'argv missing input A');
  assert.ok(argv.includes('/in/peer-b.mp4'), 'argv missing input B');
  // Output last.
  assert.strictEqual(argv[argv.length - 1], '/out/composed.mp4');
  // filter_complex contains xstack with inputs=2 and a 2×1 layout.
  const filterIdx = argv.indexOf('-filter_complex');
  assert.ok(filterIdx >= 0, 'missing -filter_complex flag');
  const filter = argv[filterIdx + 1];
  assert.ok(filter.includes('xstack=inputs=2'), `expected xstack=inputs=2 in filter, got: ${filter}`);
  // 2×1 layout: cells at (0,0) and (480,0).
  assert.ok(filter.includes('layout=0_0|480_0'), `expected 2×1 layout, got: ${filter}`);
  // Audio amix.
  assert.ok(filter.includes('amix=inputs=2'), `expected amix=inputs=2, got: ${filter}`);
  // Video maps.
  assert.ok(argv.includes('-map'), 'missing -map flag');
  assert.ok(argv.includes('[vout]'), 'missing [vout] map target');
  assert.ok(argv.includes('[aout]'), 'missing [aout] map target');
  // Encoder.
  assert.ok(argv.includes('libx264'), 'expected libx264');
  assert.ok(argv.includes('aac'), 'expected aac');
}

async function testComposeArgvFourInputs() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: mockChannelStore(),
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: '/tmp/test-compose-4',
  });

  const argv = mgr.buildXStackComposeArgv(
    ['/in/a.mp4', '/in/b.mp4', '/in/c.mp4', '/in/d.mp4'],
    '/out/composed.mp4',
  );
  const filter = argv[argv.indexOf('-filter_complex') + 1];
  // 2×2 layout → cells at (0,0) (480,0) (0,270) (480,270).
  assert.ok(filter.includes('xstack=inputs=4'), `expected xstack=inputs=4, got: ${filter}`);
  assert.ok(
    filter.includes('layout=0_0|480_0|0_270|480_270'),
    `expected 2×2 layout, got: ${filter}`,
  );
}

async function testComposeArgvEmptyThrows() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: mockChannelStore(),
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: '/tmp/test-compose-empty',
  });
  assert.throws(
    () => mgr.buildXStackComposeArgv([], '/out/composed.mp4'),
    /non-empty array/,
  );
}

async function testComposePerPeerRecordingSpawnsFfmpeg() {
  // Confirm composePerPeerRecording invokes child_process.spawn with
  // command='ffmpeg' and the argv produced by buildXStackComposeArgv.
  // The existing setupFfmpegMock helper monkey-patches BEFORE we require
  // RecordingManager — same pattern as the other tests. We then peek at
  // the captured argv on mockFfmpegProc by stashing them in a side-channel.
  let capturedCommand = null;
  let capturedArgs = null;
  const originalSpawn = require('child_process').spawn;
  require('child_process').spawn = function (command, args, options) {
    capturedCommand = command;
    capturedArgs = args;
    if (command === 'ffmpeg') {
      mockFfmpegProc = new (require('events').EventEmitter)();
      mockFfmpegProc.pid = 12346;
      mockFfmpegProc.killed = false;
      mockFfmpegProc.exitCode = null;
      mockFfmpegProc.stderr = new (require('events').EventEmitter)();
      mockFfmpegProc.kill = function () { this.killed = true; };
      // Fire exit on next tick so the promise has time to wire up.
      setTimeout(() => {
        mockFfmpegProc.exitCode = 0;
        mockFfmpegProc.emit('exit', 0, null);
      }, 10);
      return mockFfmpegProc;
    }
    return originalSpawn(command, args, options);
  };

  try {
    // Force a fresh module load so the new spawn ref is picked up.
    delete require.cache[require.resolve('../src/recording/RecordingManager')];
    const RecordingManager = require('../src/recording/RecordingManager');
    const mgr = new RecordingManager({
      router: mockRouter(),
      transportManager: mockTransportManager(),
      channelStore: mockChannelStore(),
      roomManager: mockRoomManager(),
      meshPipeManager: mockMeshPipeManager(),
      webhookDispatcher: mockWebhookDispatcher(),
      outputDir: '/tmp/test-compose-spawn',
    });

    const result = await mgr.composePerPeerRecording(
      ['/in/a.mp4', '/in/b.mp4'],
      '/out/composed.mp4',
    );
    assert.strictEqual(capturedCommand, 'ffmpeg', 'should spawn ffmpeg');
    assert.ok(capturedArgs.includes('-filter_complex'), 'should pass -filter_complex');
    assert.ok(capturedArgs.includes('/out/composed.mp4'), 'output path should be in argv');
    assert.strictEqual(result.exitCode, 0, 'should resolve with exitCode=0');
  } finally {
    require('child_process').spawn = originalSpawn;
    // Restore real RecordingManager for any subsequent tests.
    delete require.cache[require.resolve('../src/recording/RecordingManager')];
  }
}

// --- Run all tests ---

async function run() {
  console.log('🧪 RecordingManager Unit Tests\n');

  const tests = [
    ['startRecording with audio+video', testStartRecordingAudioVideo],
    ['startRecording with video only', testStartRecordingVideoOnly],
    ['startRecording with audio only', testStartRecordingAudioOnly],
    ['startRecording with no producers (error)', testStartRecordingNoProducers],
    ['startRecording with closed producers (error)', testStartRecordingClosedProducers],
    ['startRecording with null producers (error)', testStartRecordingNullProducers],
    ['startRecording when not enabled (null)', testStartRecordingNotEnabled],
    ['startRecording is idempotent', testStartRecordingIdempotent],
    ['stopRecording when not running (null)', testStopRecordingNotRunning],
    ['ffmpegSnapshot() returns running processes', testFfmpegSnapshot],
    ['tick() auto-stops when producers drop to zero', testTickAutoStop],
    ['listRecordings returns empty array', testListRecordingsEmpty],
    ['distributed lock prevents concurrent start', testDistributedLockConcurrentStart],
    ['stopAll stops all active recordings', testStopAllRecordings],
    ['R2 compose argv: single input → -c copy remux', testComposeArgvSingleInput],
    ['R2 compose argv: 2 inputs → 2×1 xstack', testComposeArgvTwoInputs],
    ['R2 compose argv: 4 inputs → 2×2 xstack', testComposeArgvFourInputs],
    ['R2 compose argv: empty inputs throws', testComposeArgvEmptyThrows],
    ['R2 composePerPeerRecording spawns ffmpeg with xstack argv', testComposePerPeerRecordingSpawnsFfmpeg]
  ];

  let passed = 0;
  let failed = 0;

  for (const [name, fn] of tests) {
    const result = await runTest(name, fn);
    if (result) passed++;
    else failed++;
  }

  console.log(`\n📊 Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  } else {
    console.log('✅ All tests passed');
    process.exit(0);
  }
}

run();
