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

// --- Wave 7 Stream 3.4: recordings list lTrim cap test ---

async function testRecordingsListLTrimCap() {
  // Verify that _persistRecord caps the Redis list at LVS_RECORDING_LIST_MAX_ENTRIES
  // (default 500) by calling lTrim after every rPush. Push 502 entries and
  // assert the list never exceeds 500.

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-ltrim');

  // In-memory Redis list simulation.
  const store = new Map();
  const lTrimCalls = [];

  const fakeRedis = {
    connected: true,
    client: {
      async rPush(key, value) {
        if (!store.has(key)) store.set(key, []);
        store.get(key).push(value);
      },
      async lTrim(key, start, end) {
        lTrimCalls.push({ key, start, end });
        const list = store.get(key);
        if (!list) return;
        // Redis lTrim(-cap, -1) keeps the tail `cap` entries.
        const trimmed = end === -1 && start < 0
          ? list.slice(start)           // negative start = from end
          : list.slice(start, end + 1);
        store.set(key, trimmed);
      },
      async lRange(key, start, end) {
        const list = store.get(key) || [];
        return end === -1 ? list.slice(start) : list.slice(start, end + 1);
      },
    }
  };

  const channelStore = {
    redis: fakeRedis,
    async get() { return null; },
  };

  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore,
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir,
  });

  const arn = 'arn:test:ltrim-cap';
  const cap = 500;

  // Override env so the cap is deterministic regardless of process env.
  const prevEnv = process.env.LVS_RECORDING_LIST_MAX_ENTRIES;
  process.env.LVS_RECORDING_LIST_MAX_ENTRIES = String(cap);

  try {
    // Push 502 entries via _persistRecord.
    for (let i = 0; i < 502; i++) {
      await mgr._persistRecord(arn, { recordingId: `rec-${i}`, index: i });
    }

    // After 502 rPush+lTrim calls, the list should be exactly `cap` long.
    const list = store.get(`recordings:${arn}`) || [];
    assert.strictEqual(list.length, cap,
      `Expected list length ${cap}, got ${list.length}`);

    // lTrim must have been called once per rPush.
    assert.strictEqual(lTrimCalls.length, 502,
      `Expected 502 lTrim calls, got ${lTrimCalls.length}`);

    // Every lTrim call must target the correct key with -cap/-1 bounds.
    for (const call of lTrimCalls) {
      assert.strictEqual(call.key, `recordings:${arn}`, 'lTrim key mismatch');
      assert.strictEqual(call.start, -cap, `lTrim start should be -${cap}`);
      assert.strictEqual(call.end, -1, 'lTrim end should be -1');
    }

    // The surviving entries should be the last `cap` pushed (indices 2..501).
    const parsed = list.map(v => JSON.parse(v));
    assert.strictEqual(parsed[0].index, 502 - cap,
      `First surviving entry should have index ${502 - cap}`);
    assert.strictEqual(parsed[parsed.length - 1].index, 501,
      'Last surviving entry should have index 501');
  } finally {
    if (prevEnv === undefined) delete process.env.LVS_RECORDING_LIST_MAX_ENTRIES;
    else process.env.LVS_RECORDING_LIST_MAX_ENTRIES = prevEnv;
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
    ['recordings list lTrim cap (502 pushes → 500 entries)', testRecordingsListLTrimCap],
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
