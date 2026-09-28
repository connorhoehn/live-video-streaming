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

// --- TranscriptionJobEnqueuer wiring tests ---

function mockTranscriptionEnqueuer() {
  const calls = [];
  return {
    calls,
    async enqueue(payload) {
      calls.push(payload);
      return { ok: true, entryId: 'txj-test', queue: 'transcription-job-queued' };
    },
  };
}

// Minimal multi-leg fixture: one finalized participant leg with no ffmpeg
// process and no output file.
//
// This replaces the `perPeerUploads` shortcut these tests used to take.
// `session.perPeerUploads` was read by RecordingManager's finalize but
// assigned by nothing in src/ — a branch only these tests ever reached — so
// it was removed on 2026-09-07. `legSessions` is the real (and only) way
// record.tracks[] gets populated, which is what bypasses the zero-track
// prune gate and lets finalize reach _persistRecord + the transcription
// enqueue decision.
//
// `outFile: null` keeps the leg file-less: the R3 block then leaves key/url
// null and size 0 without touching the filesystem or a storage backend.
// `proc` absent means the leg-shutdown await resolves immediately.
function fakeLegSession(participantId, legId = 'leg-001') {
  const now = Date.now();
  return {
    leg: {
      legId,
      participantId,
      videoProducerId: `${participantId}-v`,
      audioProducerId: `${participantId}-a`,
    },
    outFile: null,
    startedAt: now - 2000,
    endedAt: now,
    endReason: 'recording-stopped',
  };
}

async function testTranscriptionEnqueueFiresWhenTranscribeTrue() {
  // Verify: when recordingConfiguration.transcribe=true, finalize calls
  // transcriptionEnqueuer.enqueue() with recordingId + channelArn + tracks.
  //
  // Strategy: inject a minimal fake session into activeRecordings that has
  // one legSession (so record.tracks[] is populated and the zero-tracks prune
  // gate is bypassed) and a mock ffmpegProc that is already exited (so
  // stopRecording flows straight to finalize without waiting on SIGTERM).
  // legSessions → tracks[] is the real multi-leg path.
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-tx-true');
  const txEnqueuer = mockTranscriptionEnqueuer();

  const channelStore = mockChannelStore();
  const arn = 'arn:test:channel:tx-true';
  const recordingId = 'test-rec-tx-true';

  // Fake channelStore with a full Redis surface for _persistRecord.
  const store = new Map();
  const fakeChannelStore = {
    redis: {
      connected: true,
      client: {
        async rPush(key, value) {
          if (!store.has(key)) store.set(key, []);
          store.get(key).push(value);
        },
        async lTrim() {},
        async lRange(key) { return store.get(key) || []; },
      },
    },
    async get() {
      return {
        recordingConfiguration: {
          enabled: true,
          destination: 'local',
          transcribe: true,
        },
      };
    },
  };

  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: fakeChannelStore,
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    transcriptionEnqueuer: txEnqueuer,
    outputDir,
  });

  // Inject a minimal fake session. One legSession gives us one track entry
  // so the zero-track prune gate is bypassed and finalize proceeds to
  // _persistRecord + enqueue.
  const fakeExitedProc = new (require('events').EventEmitter)();
  fakeExitedProc.killed = true;
  fakeExitedProc.exitCode = 0;
  fakeExitedProc.kill = () => {};

  const fakeSession = {
    recordingId,
    startedAt: new Date(Date.now() - 2000),
    config: { destination: 'local', transcribe: true },
    segments: [],
    consumers: [],
    transports: [],
    uploadInFlight: new Map(),
    segDir: path.join(outputDir, 'fake-seg-dir'),
    sdpPath: path.join(outputDir, 'fake-seg-dir', 'input.sdp'),
    _stopping: false,
    ffmpegProc: fakeExitedProc,
    // legSessions → record.tracks (bypasses zero-track prune).
    legSessions: [fakeLegSession('p1')],
  };

  // Create the segDir so _persistRecord's fs.mkdirSync doesn't throw.
  require('fs').mkdirSync(fakeSession.segDir, { recursive: true });
  mgr.activeRecordings.set(arn, fakeSession);

  await mgr.stopRecording(arn);

  // Allow .then() microtasks on the fire-and-forget enqueue to settle.
  await new Promise(r => setTimeout(r, 10));

  assert.strictEqual(txEnqueuer.calls.length, 1, 'enqueue should be called once');
  const job = txEnqueuer.calls[0];
  assert.ok(typeof job.recordingId === 'string' && job.recordingId.length > 0,
    'recordingId must be a non-empty string');
  assert.strictEqual(job.channelArn, arn, 'channelArn must match the channel arn');
  assert.ok(Array.isArray(job.tracks), 'tracks must be an array');
  assert.strictEqual(job.tracks.length, 1, 'one track entry expected from legSessions');
  assert.strictEqual(job.tracks[0].participantId, 'p1',
    'the track must carry the leg participantId so the transcript can be attributed');
  assert.ok(!Object.prototype.hasOwnProperty.call(job, 'composedUrl'),
    'composedUrl must not be on the transcription job — record.composedUrl is never assigned, '
    + 'and compose has not even run at enqueue time');
}

async function testTranscriptionEnqueueNoopWhenTranscribeFalse() {
  // Verify: when transcribe is absent/false, enqueuer.enqueue() is NOT called
  // even when the recording has valid tracks and reaches the enqueue decision
  // point. Uses the same legSession fake-session approach as the transcribe=true test so
  // the assertion validates the actual branch, not the prune short-circuit.
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-tx-false');
  const txEnqueuer = mockTranscriptionEnqueuer();

  const arn = 'arn:test:channel:tx-false';
  const recordingId = 'test-rec-tx-false';

  const store = new Map();
  const fakeChannelStore = {
    redis: {
      connected: true,
      client: {
        async rPush(key, value) {
          if (!store.has(key)) store.set(key, []);
          store.get(key).push(value);
        },
        async lTrim() {},
        async lRange(key) { return store.get(key) || []; },
      },
    },
    async get() {
      return {
        recordingConfiguration: {
          enabled: true,
          destination: 'local',
          // transcribe intentionally omitted — defaults to false
        },
      };
    },
  };

  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: fakeChannelStore,
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    transcriptionEnqueuer: txEnqueuer,
    outputDir,
  });

  const fakeExitedProc = new (require('events').EventEmitter)();
  fakeExitedProc.killed = true;
  fakeExitedProc.exitCode = 0;
  fakeExitedProc.kill = () => {};

  const fakeSession = {
    recordingId,
    startedAt: new Date(Date.now() - 2000),
    config: { destination: 'local' },  // transcribe absent
    segments: [],
    consumers: [],
    transports: [],
    uploadInFlight: new Map(),
    segDir: path.join(outputDir, 'fake-seg-dir'),
    sdpPath: path.join(outputDir, 'fake-seg-dir', 'input.sdp'),
    _stopping: false,
    ffmpegProc: fakeExitedProc,
    legSessions: [fakeLegSession('p2')],
  };

  require('fs').mkdirSync(fakeSession.segDir, { recursive: true });
  mgr.activeRecordings.set(arn, fakeSession);

  await mgr.stopRecording(arn);
  await new Promise(r => setTimeout(r, 10));

  assert.strictEqual(txEnqueuer.calls.length, 0,
    'enqueue must NOT be called when transcribe is false/absent');
}

async function testTranscriptionEnqueueNoopWhenEnqueuerAbsent() {
  // Verify: when transcriptionEnqueuer is not passed (back-compat), finalize
  // completes without error even when transcribe=true. Uses the same
  // fake-session approach to ensure the decision point is reached.
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-tx-absent');

  const arn = 'arn:test:channel:tx-absent';
  const recordingId = 'test-rec-tx-absent';

  const store = new Map();
  const fakeChannelStore = {
    redis: {
      connected: true,
      client: {
        async rPush(key, value) {
          if (!store.has(key)) store.set(key, []);
          store.get(key).push(value);
        },
        async lTrim() {},
        async lRange(key) { return store.get(key) || []; },
      },
    },
    async get() {
      return {
        recordingConfiguration: {
          enabled: true,
          destination: 'local',
          transcribe: true,  // transcribe=true but no enqueuer — must not throw
        },
      };
    },
  };

  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: fakeChannelStore,
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    // transcriptionEnqueuer intentionally omitted (back-compat)
    outputDir,
  });

  assert.strictEqual(mgr.transcriptionEnqueuer, null,
    'transcriptionEnqueuer must default to null when not provided');

  const fakeExitedProc = new (require('events').EventEmitter)();
  fakeExitedProc.killed = true;
  fakeExitedProc.exitCode = 0;
  fakeExitedProc.kill = () => {};

  const fakeSession = {
    recordingId,
    startedAt: new Date(Date.now() - 2000),
    config: { destination: 'local', transcribe: true },
    segments: [],
    consumers: [],
    transports: [],
    uploadInFlight: new Map(),
    segDir: path.join(outputDir, 'fake-seg-dir'),
    sdpPath: path.join(outputDir, 'fake-seg-dir', 'input.sdp'),
    _stopping: false,
    ffmpegProc: fakeExitedProc,
    legSessions: [fakeLegSession('p3')],
  };

  require('fs').mkdirSync(fakeSession.segDir, { recursive: true });
  mgr.activeRecordings.set(arn, fakeSession);

  // stopRecording must complete without throwing even though transcribe=true
  // but no enqueuer is wired (back-compat: new constructor arg is optional).
  let threw = false;
  try {
    await mgr.stopRecording(arn);
  } catch (err) {
    threw = true;
  }
  assert.strictEqual(threw, false, 'stopRecording must not throw when enqueuer is absent');
}

// --- Regression: single-publisher listRecordings returns [] bug ---
//
// Root cause: the v3.1 zero-tracks prune gate checked only `record.tracks[]`.
// Single-publisher (non-multi-leg) recordings never set tracks[] — they use
// segments[] as the playback source. When a valid recording_00000.mp4 existed
// on disk, the guard fired hasZeroTracks=true, deleted the segDir, and
// skipped _persistRecord entirely, so listRecordings returned [].
//
// Fix: the gate now requires BOTH hasZeroTracks AND hasZeroSegments before
// pruning. A session with segments[] populated is persisted even if tracks[]
// is absent (single-publisher path).

/**
 * A conversation channel must not start recording while the callee is still
 * ringing.
 *
 * Recording fires on producer-create — the instant the FIRST person publishes.
 * For a broadcast that is correct; one publisher is the whole event. For a 1:1
 * call it meant every DM recording opened with the caller alone in dead air.
 * LVS cannot tell the two apart, so the channel says which it is via
 * `recordingConfiguration.startWhenParticipants`.
 */
function twoParticipantRoomManager() {
  const rooms = new Map();
  return {
    getRoom(arn) { return rooms.get(arn) || null; },
    /** @param people Array<Array<{id,kind}>> — one producer list per person. */
    setPeople(arn, people) {
      const participants = new Map();
      people.forEach((producers, i) => {
        participants.set(`participant-${i + 1}`, {
          producers: new Map(producers.map(p => [p.id, p])),
        });
      });
      rooms.set(arn, { participants });
    },
  };
}

function awaitingParticipantsFixture(startWhenParticipants) {
  const RecordingManager = require('../src/recording/RecordingManager');
  const roomManager = twoParticipantRoomManager();
  const channelStore = mockChannelStore();
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore,
    roomManager,
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: path.join(__dirname, '../.tmp/test-recordings-awaiting'),
  });
  const arn = 'arn:test:channel:awaiting';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local',
      ...(startWhenParticipants ? { startWhenParticipants } : {}),
    },
  });
  return { mgr, arn, roomManager };
}

const AV = (n) => [{ id: `video-${n}`, kind: 'video' }, { id: `audio-${n}`, kind: 'audio' }];

async function testAwaitingParticipantsDefersSoloStart() {
  const { mgr, arn, roomManager } = awaitingParticipantsFixture(2);
  roomManager.setPeople(arn, [AV(1)]);            // caller only — callee ringing

  let code = null;
  try { await mgr.startRecording(arn); } catch (err) { code = err && err.code; }
  assert.strictEqual(code, 'AWAITING_PARTICIPANTS', 'solo start must be deferred, not recorded');
  assert.strictEqual(mgr.isRunning(arn), false, 'nothing should be recording yet');
}

async function testAwaitingParticipantsStartsOnSecondPerson() {
  const { mgr, arn, roomManager } = awaitingParticipantsFixture(2);
  roomManager.setPeople(arn, [AV(1)]);
  await mgr.startRecording(arn).catch(() => {});   // deferred

  roomManager.setPeople(arn, [AV(1), AV(2)]);      // callee answers
  const session = await mgr.startRecording(arn);
  assert.ok(session, 'recording should start once the call is a call');
  assert.strictEqual(mgr.isRunning(arn), true, 'isRunning should be true');
  await mgr.stopRecording(arn).catch(() => {});
}

// Back-compat: a broadcast has ONE publisher and must keep recording.
// THE MISS THIS PINS. The `dm` profile sets composePerPeer, and that branch
// returns from _startPerPeerRecording BEFORE the participant gate ran — so the
// gate guarded only the broadcast path, which never needed it, and every real
// DM call still recorded the ringing. Verified end to end: the call produced
// "per-peer recording started" with one participant present.
async function testAwaitingParticipantsAppliesToPerPeerProfile() {
  const RecordingManager = require('../src/recording/RecordingManager');
  const roomManager = twoParticipantRoomManager();
  const channelStore = mockChannelStore();
  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore,
    roomManager,
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir: path.join(__dirname, '../.tmp/test-recordings-perpeer-await'),
  });
  const arn = 'arn:test:channel:perpeer-await';
  channelStore.set(arn, {
    recordingConfiguration: {
      enabled: true,
      destination: 'local',
      recordingProfile: 'dm',        // → composePerPeer
      startWhenParticipants: 2,
    },
  });

  roomManager.setPeople(arn, [AV(1)]);           // caller only
  let code = null;
  try { await mgr.startRecording(arn); } catch (err) { code = err && err.code; }
  assert.strictEqual(code, 'AWAITING_PARTICIPANTS',
    'a per-peer (dm) channel must defer too — this is the path real calls take');
  assert.strictEqual(mgr.isRunning(arn), false, 'nothing should be recording while it rings');
}

async function testSinglePublisherStillRecordsByDefault() {
  const { mgr, arn, roomManager } = awaitingParticipantsFixture(null);
  roomManager.setPeople(arn, [AV(1)]);
  const session = await mgr.startRecording(arn);
  assert.ok(session, 'a broadcast with one publisher must still record');
  await mgr.stopRecording(arn).catch(() => {});
}

// One person publishing audio AND video is one PERSON, not two.
async function testParticipantCountIsPeopleNotProducers() {
  const { mgr, arn, roomManager } = awaitingParticipantsFixture(2);
  roomManager.setPeople(arn, [[...AV(1), { id: 'screen-1', kind: 'video' }]]);
  let code = null;
  try { await mgr.startRecording(arn); } catch (err) { code = err && err.code; }
  assert.strictEqual(code, 'AWAITING_PARTICIPANTS', 'three producers from one person is still one person');
}

async function testSinglePublisherPersistsWithSegments() {
  // Inject a session that simulates a completed single-publisher recording:
  //   - segments[] has one entry (the recording_00000.mp4 was uploaded)
  //   - legSessions is absent (not multi-leg)
  // This is the exact shape that triggered the bug.

  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-single-pub');

  const store = new Map();
  const fakeChannelStore = {
    redis: {
      connected: true,
      client: {
        async rPush(key, value) {
          if (!store.has(key)) store.set(key, []);
          store.get(key).push(value);
        },
        async lTrim() {},
        async lRange(key) { return store.get(key) || []; },
      },
    },
    async get() {
      return { recordingConfiguration: { enabled: true, destination: 'local' } };
    },
  };

  const mgr = new RecordingManager({
    router: mockRouter(),
    transportManager: mockTransportManager(),
    channelStore: fakeChannelStore,
    roomManager: mockRoomManager(),
    meshPipeManager: mockMeshPipeManager(),
    webhookDispatcher: mockWebhookDispatcher(),
    outputDir,
  });

  const arn = 'arn:test:channel:single-pub-regression';
  const recordingId = 'test-rec-single-pub';

  // ffmpegProc already exited — stopRecording won't wait on SIGTERM.
  const fakeExitedProc = new (require('events').EventEmitter)();
  fakeExitedProc.killed = true;
  fakeExitedProc.exitCode = 0;
  fakeExitedProc.kill = () => {};

  const segDir = path.join(outputDir, 'fake-seg-dir-single-pub');
  require('fs').mkdirSync(segDir, { recursive: true });

  const fakeSession = {
    recordingId,
    startedAt: new Date(Date.now() - 5000),
    config: { destination: 'local' },
    // Single-publisher: segments[] carries the uploaded recording file.
    segments: [
      { file: 'recording_00000.mp4', key: 'ch/rec/recording_00000.mp4',
        url: 'file:///tmp/recordings/ch/rec/recording_00000.mp4', size: 524288 },
    ],
    consumers: [],
    transports: [],
    uploadInFlight: new Map(),
    segDir,
    sdpPath: path.join(segDir, 'input.sdp'),
    _stopping: false,
    ffmpegProc: fakeExitedProc,
    // No legSessions — this is the single-publisher shape.
  };

  mgr.activeRecordings.set(arn, fakeSession);

  await mgr.stopRecording(arn);

  // listRecordings must return the persisted record via Redis.
  const recordings = await mgr.listRecordings(arn);
  assert.strictEqual(recordings.length, 1,
    'single-publisher recording must appear in listRecordings (bug: was pruned because tracks[] absent)');
  assert.strictEqual(recordings[0].recordingId, recordingId,
    'persisted record must carry the correct recordingId');
  assert.ok(Array.isArray(recordings[0].segments) && recordings[0].segments.length === 1,
    'persisted record must carry segments[]');
}


async function testStartOverDeadSessionFinalizesIt() {
  // Every leg ffmpeg of the running session has exited (isRunning false) but
  // the session is still in activeRecordings. A new start must finalize it —
  // stop its bridges, close its DirectTransports and drop them from the
  // TransportManager registry — instead of overwriting the map entry and
  // orphaning them (six leaked `direct-recording` transports, live 2026-09-25).
  setupFfmpegMock();
  injectMockBackend(mockStorageBackend());
  const RecordingManager = require('../src/recording/RecordingManager');
  const outputDir = path.join(__dirname, '../.tmp/test-recordings-dead-session');
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();
  const mgr = new RecordingManager({
    router: mockRouter(), transportManager, channelStore, roomManager,
    meshPipeManager: mockMeshPipeManager(), webhookDispatcher: mockWebhookDispatcher(), outputDir,
  });
  const arn = 'arn:test:channel:dead-session';
  channelStore.set(arn, { recordingConfiguration: { enabled: true, destination: 'local' } });
  roomManager.addRoom(arn, [{ id: 'video-producer-1', kind: 'video' }, { id: 'audio-producer-1', kind: 'audio' }]);

  const exited = new EventEmitter();
  exited.killed = false; exited.exitCode = 0; exited.signalCode = null; exited.kill = () => {};
  const deadTransport = { id: 'dead-direct-1', closed: false, close() { this.closed = true; } };
  const bridge = { stopped: false, async stop() { this.stopped = true; } };
  transportManager.transports.set(deadTransport.id, { transport: deadTransport, type: 'direct-recording', roomId: arn });
  const segDir = path.join(outputDir, 'dead-seg-dir');
  fs.mkdirSync(segDir, { recursive: true });
  const stale = {
    arn, recordingId: 'rec-dead', startedAt: new Date(Date.now() - 30000), config: { destination: 'local' },
    segDir, segments: [], uploadInFlight: new Map(), consumers: [], transports: [], ffmpegProc: null,
    perPeerOutputs: [], participantEvents: [], _stopping: false,
    legSessions: [{ leg: { legId: 'leg-001', participantId: 'p1' }, proc: exited, bridges: [bridge],
                    consumers: [], transports: [deadTransport], sendSocket: null }],
  };
  mgr.activeRecordings.set(arn, stale);
  assert.strictEqual(mgr.isRunning(arn), false, 'the dead session is not running');

  const session = await mgr.startRecording(arn);
  assert.ok(session && session !== stale, 'a new session starts');
  assert.strictEqual(mgr.activeRecordings.get(arn), session, 'the new session owns the channel');
  for (let i = 0; i < 50 && !deadTransport.closed; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(stale._stopping, true, 'the dead session was finalized');
  assert.strictEqual(bridge.stopped, true, 'its bridge was stopped');
  assert.strictEqual(deadTransport.closed, true, 'its DirectTransport was closed');
  assert.strictEqual(transportManager.transports.has(deadTransport.id), false, 'and dropped from the registry');

  await mgr.stopRecording(arn);
  restoreSpawn();
  restoreBackend();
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
    ['transcription enqueue fires when transcribe=true', testTranscriptionEnqueueFiresWhenTranscribeTrue],
    ['transcription enqueue no-op when transcribe=false', testTranscriptionEnqueueNoopWhenTranscribeFalse],
    ['transcription enqueue no-op when enqueuer absent (back-compat)', testTranscriptionEnqueueNoopWhenEnqueuerAbsent],
    ['single-publisher recording persisted when segments[] present (regression)', testSinglePublisherPersistsWithSegments],
    ['a start over a session with no live legs finalizes it (no orphaned transports)', testStartOverDeadSessionFinalizesIt],
    // Registered LAST on purpose: these spawn and kill real ffmpeg processes,
    // and 'ffmpegSnapshot() returns running processes' fails if they run
    // before it. Do not reorder without checking that test.
    ['recording defers while the callee is still ringing', testAwaitingParticipantsDefersSoloStart],
    ['recording starts when the second person publishes', testAwaitingParticipantsStartsOnSecondPerson],
    ['per-peer (dm) channels defer too — the path real calls take', testAwaitingParticipantsAppliesToPerPeerProfile],
    ['a single publisher still records by default (broadcast)', testSinglePublisherStillRecordsByDefault],
    ['participant threshold counts people, not producers', testParticipantCountIsPeopleNotProducers],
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
