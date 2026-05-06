/**
 * Unit tests for ThumbnailManager (hub#504).
 *
 * Mocks: router, transportManager, channelStore, roomManager, webhookDispatcher, ffmpeg spawn.
 * Covers:
 *   - ensureChannel starts ffmpeg consumer + thumbnail extraction
 *   - stop cleans up ffmpeg + transport + consumer
 *   - NO_PRODUCERS error when channel has no video producer
 *   - ffmpeg exit triggers cleanup
 *   - multiple ensureChannel calls are idempotent
 *   - tick stops channels with no producers
 *   - tick emits webhook when thumbnail mtime changes
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// Stub ThumbnailManager's spawn import before requiring the module.
const mockSpawn = (() => {
  const procs = [];
  return {
    impl: (bin, args, opts) => {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.kill = (sig) => {
        proc.killed = true;
        setTimeout(() => proc.emit('exit', null, sig), 10);
      };
      proc.stderr = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stdin = { end: () => {} };
      procs.push({ bin, args, opts, proc });
      return proc;
    },
    procs,
    reset: () => { procs.length = 0; },
  };
})();

// Monkey-patch require('child_process').spawn
const Module = require('module');
const origLoad = Module._load;
Module._load = function(request, parent) {
  if (request === 'child_process') {
    const cp = origLoad.apply(this, arguments);
    return { ...cp, spawn: mockSpawn.impl };
  }
  return origLoad.apply(this, arguments);
};

const ThumbnailManager = require('../src/thumbnails/ThumbnailManager');

// ── Test doubles ─────────────────────────────────────────────────────────────

function mockRouter() {
  const transports = [];
  return {
    id: 'router-1',
    rtpCapabilities: { codecs: [{ kind: 'video', mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 }] },
    async createPlainTransport(opts) {
      const consumers = [];
      const t = {
        id: `transport-${Date.now()}-${Math.random()}`,
        async connect(params) {},
        async consume({ producerId, rtpCapabilities, paused }) {
          const c = {
            id: `consumer-${Date.now()}-${Math.random()}`,
            kind: 'video',
            producerId,
            rtpParameters: {
              codecs: [{ mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 }],
            },
            close: () => {},
          };
          consumers.push(c);
          return c;
        },
        close: () => {},
      };
      transports.push(t);
      return t;
    },
  };
}

function mockTransportManager() {
  return {
    transports: new Map(),
  };
}

function mockChannelStore({ channels = {} } = {}) {
  return {
    async get(arn) {
      return channels[arn] || null;
    },
  };
}

function mockRoomManager({ rooms = {} } = {}) {
  return {
    getRoom(arn) {
      return rooms[arn] || null;
    },
  };
}

function mockWebhookDispatcher() {
  const emitted = [];
  return {
    async emit(arn, event, payload) {
      emitted.push({ arn, event, payload });
    },
    emitted,
  };
}

function mockFs() {
  const files = new Map();
  return {
    mkdirSync(p, opts) {},
    writeFileSync(p, data) { files.set(p, { data, mtimeMs: Date.now() }); },
    unlinkSync(p) { files.delete(p); },
    statSync(p) {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return { size: f.data.length, mtimeMs: f.mtimeMs };
    },
    files,
    _touch(p, mtimeMs) {
      const f = files.get(p);
      if (f) f.mtimeMs = mtimeMs;
    },
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    mockSpawn.reset();
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function testEnsureChannelStartsPipeline() {
  const arn = 'arn:local:channel:test/thumb-test';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true, intervalSeconds: 5 } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map([
          ['p1', {
            id: 'p1',
            producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
          }],
        ]),
      },
    },
  });
  const webhookDispatcher = mockWebhookDispatcher();

  // Monkey-patch fs for this test
  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  fs.mkdirSync = () => {};
  fs.writeFileSync = () => {};

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    webhookDispatcher,
    outputDir: '/tmp/test-thumbnails',
  });

  const session = await mgr.ensureChannel(arn);

  assert.ok(session, 'session should be created');
  assert.ok(session.transport, 'session should have transport');
  assert.ok(session.consumer, 'session should have consumer');
  assert.ok(session.ffmpegProc, 'session should have ffmpegProc');
  assert.strictEqual(session.intervalSeconds, 5, 'intervalSeconds should match config');
  assert.strictEqual(mgr.isRunning(arn), true, 'manager should report running');
  assert.strictEqual(mockSpawn.procs.length, 1, 'ffmpeg should be spawned once');

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
}

async function testStopCleansUpPipeline() {
  const arn = 'arn:local:channel:test/stop-test';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map([
          ['p1', {
            id: 'p1',
            producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
          }],
        ]),
      },
    },
  });

  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  fs.mkdirSync = () => {};
  fs.writeFileSync = () => {};
  fs.unlinkSync = () => {};

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    outputDir: '/tmp/test-thumbnails',
  });

  await mgr.ensureChannel(arn);
  assert.strictEqual(mgr.isRunning(arn), true, 'should be running before stop');

  const stopped = await mgr.stop(arn);

  assert.strictEqual(stopped, true, 'stop should return true');
  assert.strictEqual(mgr.isRunning(arn), false, 'should not be running after stop');
  assert.strictEqual(mgr.sessions.has(arn), false, 'session should be deleted');

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
  fs.unlinkSync = origUnlink;
}

async function testNoProducersThrowsError() {
  const arn = 'arn:local:channel:test/no-producers';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map(),
      },
    },
  });

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    outputDir: '/tmp/test-thumbnails',
  });

  let threw = false;
  let errCode = null;
  try {
    await mgr.ensureChannel(arn);
  } catch (err) {
    threw = true;
    errCode = err.code;
  }

  assert.strictEqual(threw, true, 'should throw when no producers');
  assert.strictEqual(errCode, 'NO_PRODUCERS', 'error code should be NO_PRODUCERS');
}

async function testFfmpegExitTriggersCleanup() {
  const arn = 'arn:local:channel:test/ffmpeg-exit';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map([
          ['p1', {
            id: 'p1',
            producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
          }],
        ]),
      },
    },
  });

  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  fs.mkdirSync = () => {};
  fs.writeFileSync = () => {};
  fs.unlinkSync = () => {};

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    outputDir: '/tmp/test-thumbnails',
  });

  await mgr.ensureChannel(arn);
  assert.strictEqual(mgr.isRunning(arn), true, 'should be running after ensureChannel');

  const proc = mockSpawn.procs[0].proc;
  proc.emit('exit', 0, null);

  // Give cleanup promise time to resolve
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.strictEqual(mgr.isRunning(arn), false, 'should not be running after ffmpeg exit');

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
  fs.unlinkSync = origUnlink;
}

async function testEnsureChannelIsIdempotent() {
  const arn = 'arn:local:channel:test/idempotent';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map([
          ['p1', {
            id: 'p1',
            producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
          }],
        ]),
      },
    },
  });

  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  fs.mkdirSync = () => {};
  fs.writeFileSync = () => {};

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    outputDir: '/tmp/test-thumbnails',
  });

  const session1 = await mgr.ensureChannel(arn);
  const session2 = await mgr.ensureChannel(arn);

  assert.strictEqual(session1, session2, 'should return same session');
  assert.strictEqual(mockSpawn.procs.length, 1, 'should only spawn ffmpeg once');

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
}

async function testTickStopsChannelsWithNoProducers() {
  const arn = 'arn:local:channel:test/tick-stop';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const room = {
    participants: new Map([
      ['p1', {
        id: 'p1',
        producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
      }],
    ]),
  };
  const roomManager = mockRoomManager({
    rooms: { [arn]: room },
  });

  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  const origUnlink = fs.unlinkSync;
  const origStat = fs.statSync;
  fs.mkdirSync = () => {};
  fs.writeFileSync = () => {};
  fs.unlinkSync = () => {};
  fs.statSync = () => { throw new Error('ENOENT'); };

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    outputDir: '/tmp/test-thumbnails',
  });

  await mgr.ensureChannel(arn);
  assert.strictEqual(mgr.isRunning(arn), true, 'should be running');

  // Simulate all producers removed
  room.participants.clear();

  await mgr.tick();

  assert.strictEqual(mgr.isRunning(arn), false, 'should be stopped after tick with no producers');

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
  fs.unlinkSync = origUnlink;
  fs.statSync = origStat;
}

async function testTickEmitsWebhookOnMtimeChange() {
  const arn = 'arn:local:channel:test/tick-webhook';
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    channels: {
      [arn]: { arn, thumbnailConfig: { enabled: true } },
    },
  });
  const roomManager = mockRoomManager({
    rooms: {
      [arn]: {
        participants: new Map([
          ['p1', {
            id: 'p1',
            producers: new Map([['video-1', { id: 'video-1', kind: 'video' }]]),
          }],
        ]),
      },
    },
  });
  const webhookDispatcher = mockWebhookDispatcher();
  const mockFsInst = mockFs();

  const origMkdir = fs.mkdirSync;
  const origWrite = fs.writeFileSync;
  const origStat = fs.statSync;
  fs.mkdirSync = mockFsInst.mkdirSync.bind(mockFsInst);
  fs.writeFileSync = mockFsInst.writeFileSync.bind(mockFsInst);
  fs.statSync = mockFsInst.statSync.bind(mockFsInst);

  const mgr = new ThumbnailManager({
    router,
    transportManager,
    channelStore,
    roomManager,
    webhookDispatcher,
    outputDir: '/tmp/test-thumbnails',
  });

  await mgr.ensureChannel(arn);
  const thumbPath = mgr.thumbnailPath(arn);

  // Simulate thumbnail file written by ffmpeg
  mockFsInst.files.set(thumbPath, { data: Buffer.from('fake-jpeg'), mtimeMs: Date.now() });

  await mgr.tick();

  assert.strictEqual(webhookDispatcher.emitted.length, 1, 'should emit webhook once');
  assert.strictEqual(webhookDispatcher.emitted[0].event, 'stream.thumbnail.updated');
  assert.strictEqual(webhookDispatcher.emitted[0].arn, arn);

  fs.mkdirSync = origMkdir;
  fs.writeFileSync = origWrite;
  fs.statSync = origStat;
}

async function main() {
  console.log('\n=== ThumbnailManager (hub#504) ===');
  const results = [];
  results.push(await runTest('ensureChannel starts ffmpeg consumer + thumbnail extraction', testEnsureChannelStartsPipeline));
  results.push(await runTest('stop cleans up ffmpeg + transport + consumer', testStopCleansUpPipeline));
  results.push(await runTest('NO_PRODUCERS error when channel has no video producer', testNoProducersThrowsError));
  results.push(await runTest('ffmpeg exit triggers cleanup', testFfmpegExitTriggersCleanup));
  results.push(await runTest('multiple ensureChannel calls are idempotent', testEnsureChannelIsIdempotent));
  results.push(await runTest('tick stops channels with no producers', testTickStopsChannelsWithNoProducers));
  results.push(await runTest('tick emits webhook when thumbnail mtime changes', testTickEmitsWebhookOnMtimeChange));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
