/**
 * RecordingManager → StreamEventsHub push (hub#991).
 *
 * Proves that startRecording / stopRecording emit a `recording.state.changed`
 * envelope onto the per-channel stream-events bus, and that cross-pod
 * fan-out delivers it to stage-WS subscribers on a remote pod.
 *
 * Chat-hub-fanout-style: two hubs share an in-memory fake clusterAdapter.pubsub.
 *
 * Run with: node test/recording-state-push.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const StreamEventsHub = require('../src/ws/streamEvents');

// ── Fake pubsub broker (single-process, in-memory) ───────────────────────
function makeFakePubsub() {
  const handlers = new Map(); // topic -> Set<handler>
  return {
    subscribe(topic, handler) {
      let set = handlers.get(topic);
      if (!set) { set = new Set(); handlers.set(topic, set); }
      set.add(handler);
      return `sub-${Math.random()}`;
    },
    async publish(topic, payload) {
      const set = handlers.get(topic);
      if (!set) return;
      for (const h of set) {
        try { h(topic, payload); } catch (_) { /* */ }
      }
    },
  };
}

function makeMockSocket() {
  return { received: [], emit(_event, msg) { this.received.push(msg); } };
}

// ── RecordingManager mocks (mirrors test/recording-manager.test.js) ──────
function mockRouter() {
  return {
    rtpCapabilities: {
      codecs: [
        { mimeType: 'video/H264', clockRate: 90000, payloadType: 96 },
        { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 }
      ]
    },
    async createPlainTransport() {
      return {
        id: `t-${Math.random().toString(36).slice(2, 9)}`,
        async connect() {},
        async consume({ producerId }) {
          return {
            id: `c-${producerId}`,
            rtpParameters: { codecs: [{ mimeType: 'video/H264', clockRate: 90000, payloadType: 96 }] },
            async resume() {},
            requestKeyFrame() {},
            close() {},
          };
        },
        close() {},
      };
    },
  };
}

function mockTransportManager() {
  return { transports: new Map(), getProducer(id) { return { id, closed: false }; }, getTransportForProducer() { return null; } };
}

function mockChannelStore() {
  const channels = new Map();
  return {
    redis: { connected: true, client: { async rPush() {}, async lRange() { return []; } } },
    async get(arn) { return channels.get(arn) || null; },
    set(arn, data) { channels.set(arn, data); },
  };
}

function mockRoomManager() {
  const rooms = new Map();
  return {
    getRoom(arn) { return rooms.get(arn) || null; },
    addRoom(arn, producers) {
      const participants = new Map();
      if (producers.length > 0) {
        participants.set('p1', { producers: new Map(producers.map((p) => [p.id, p])) });
      }
      rooms.set(arn, { participants });
    },
  };
}

function mockWebhookDispatcher() {
  return { async emit() {} };
}

let _activeFfmpeg = null;
function installFfmpegMock() {
  const cp = require('child_process');
  const original = cp.spawn;
  cp.spawn = function (cmd, args, opts) {
    if (cmd === 'ffmpeg') {
      const proc = new EventEmitter();
      proc.pid = 99999;
      proc.killed = false;
      proc.exitCode = null;
      proc.stderr = new EventEmitter();
      proc.kill = function () {
        this.killed = true;
        setTimeout(() => { this.exitCode = 0; this.emit('exit', 0, 'SIGTERM'); }, 10);
      };
      _activeFfmpeg = proc;
      return proc;
    }
    return original(cmd, args, opts);
  };
  return () => { cp.spawn = original; };
}

function injectBackend() {
  const storage = require('../src/storage');
  const original = storage.createBackend;
  storage.createBackend = () => ({
    async putFile(key, _localPath, _ct) {
      return { url: `https://test.example/${key}`, size: 100 };
    },
  });
  return () => { storage.createBackend = original; };
}

// ── The test ─────────────────────────────────────────────────────────────
async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) { console.error(`FAIL  ${name}: ${err && err.message}`); if (err && err.stack) console.error(err.stack); return false; }
}

async function testStartStopFansOutToRemotePod() {
  const restoreFfmpeg = installFfmpegMock();
  const restoreBackend = injectBackend();

  try {
    // Two hubs sharing one fake bus — the recording happens on hub-A
    // (the pod that owns the channel), the gateway HangoutOverlay's
    // stage-WS lives on hub-B.
    const pubsub = makeFakePubsub();
    const hubA = new StreamEventsHub();
    const hubB = new StreamEventsHub();
    hubA.setClusterAdapter({ pubsub }, 'sfu-A');
    hubB.setClusterAdapter({ pubsub }, 'sfu-B');

    const RecordingManager = require('../src/recording/RecordingManager');
    const outputDir = path.join(__dirname, '../.tmp/test-recording-state-push');
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}

    const router = mockRouter();
    const transportManager = mockTransportManager();
    const channelStore = mockChannelStore();
    const roomManager = mockRoomManager();
    const mgr = new RecordingManager({
      router,
      transportManager,
      channelStore,
      roomManager,
      meshPipeManager: { pipedProducers: new Map() },
      webhookDispatcher: mockWebhookDispatcher(),
      streamEventsHub: hubA,
      outputDir,
    });

    const arn = 'arn:test:recording-state-push';
    channelStore.set(arn, { recordingConfiguration: { enabled: true, destination: 'local' } });
    roomManager.addRoom(arn, [
      { id: 'video-producer-1', kind: 'video' },
      { id: 'audio-producer-1', kind: 'audio' },
    ]);

    // Gateway-side subscriber on the remote pod's hub-B.
    const remoteSock = makeMockSocket();
    hubB.subscribe(arn, remoteSock);

    // Local subscriber on hub-A — should also receive (e.g. a stage-WS
    // pinned to the same pod as the recorder).
    const localSock = makeMockSocket();
    hubA.subscribe(arn, localSock);

    const session = await mgr.startRecording(arn);
    assert.ok(session, 'startRecording should return a session');

    // Cross-pod delivery.
    assert.strictEqual(remoteSock.received.length, 1, 'remote pod should receive 1 frame on start');
    const startFrame = remoteSock.received[0];
    assert.strictEqual(startFrame.type, 'recording.state.changed');
    assert.strictEqual(startFrame.channelArn, arn);
    assert.strictEqual(startFrame.sourceNodeId, 'sfu-A');
    assert.strictEqual(startFrame.data.isRecording, true);
    assert.ok(startFrame.data.recordingId, 'frame carries recordingId');
    assert.ok(startFrame.data.startedAt, 'frame carries startedAt');

    // Local-pod delivery (no echo through pubsub — only the direct fanout).
    assert.strictEqual(localSock.received.length, 1, 'local pod should receive 1 frame on start');
    assert.strictEqual(localSock.received[0].data.isRecording, true);

    await mgr.stopRecording(arn);

    assert.strictEqual(remoteSock.received.length, 2, 'remote pod should receive a stop frame');
    const stopFrame = remoteSock.received[1];
    assert.strictEqual(stopFrame.type, 'recording.state.changed');
    assert.strictEqual(stopFrame.data.isRecording, false);
    assert.strictEqual(stopFrame.data.recordingId, startFrame.data.recordingId, 'stop frame names the same recordingId');

    assert.strictEqual(localSock.received.length, 2, 'local pod should also see the stop frame');
    assert.strictEqual(localSock.received[1].data.isRecording, false);
  } finally {
    restoreFfmpeg();
    restoreBackend();
  }
}

async function testNoHubIsNoOp() {
  // RecordingManager constructed without a streamEventsHub must not throw
  // when emitting state changes — the push is purely optional.
  const restoreFfmpeg = installFfmpegMock();
  const restoreBackend = injectBackend();
  try {
    const RecordingManager = require('../src/recording/RecordingManager');
    const outputDir = path.join(__dirname, '../.tmp/test-recording-state-push-nohub');
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}

    const router = mockRouter();
    const transportManager = mockTransportManager();
    const channelStore = mockChannelStore();
    const roomManager = mockRoomManager();
    const mgr = new RecordingManager({
      router,
      transportManager,
      channelStore,
      roomManager,
      meshPipeManager: { pipedProducers: new Map() },
      webhookDispatcher: mockWebhookDispatcher(),
      outputDir,
    });

    const arn = 'arn:test:no-hub';
    channelStore.set(arn, { recordingConfiguration: { enabled: true, destination: 'local' } });
    roomManager.addRoom(arn, [{ id: 'video-producer-1', kind: 'video' }]);

    const session = await mgr.startRecording(arn);
    assert.ok(session, 'start works without hub');
    await mgr.stopRecording(arn);
  } finally {
    restoreFfmpeg();
    restoreBackend();
  }
}

(async () => {
  const results = [
    await run('start + stop emit recording.state.changed; cross-pod fanout delivers to remote stage-WS', testStartStopFansOutToRemotePod),
    await run('absent streamEventsHub is a no-op (legacy callers stay green)', testNoHubIsNoOp),
  ];
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
