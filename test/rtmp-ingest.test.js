/**
 * Unit tests for RtmpIngestServer lifecycle (hub#610).
 *
 * Covers:
 *  - streamPath parsing (/live/<streamKey> validation)
 *  - prePublish: streamKey → channel resolution
 *  - postPublish: room creation, plain transport setup, FFmpeg spawn
 *  - donePublish: teardown, FFmpeg kill, transport cleanup
 *  - edge cases: unknown streamKey, malformed path
 */

'use strict';

const assert = require('assert');
const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

// ── Mock dependencies ───────────────────────────────────────────────────

function makeMockChannelStore(channels = new Map()) {
  return {
    channels,
    async resolveByKey(streamKey) {
      return channels.get(streamKey) || null;
    }
  };
}

function makeMockRoomManager() {
  const rooms = new Map();
  return {
    rooms,
    getRoom(roomId) {
      const room = rooms.get(roomId);
      if (!room) return null;
      return { ...room, participants: Object.fromEntries(room.participants) };
    },
    async createRoom({ roomId }) {
      const room = { id: roomId, participants: new Map() };
      rooms.set(roomId, room);
      return { ...room, participants: Object.fromEntries(room.participants) };
    },
    async joinRoom(roomId, participantId, opts) {
      const room = rooms.get(roomId);
      if (room && !room.participants.has(participantId)) {
        room.participants.set(participantId, { id: participantId, producers: new Map() });
      }
    },
    async addProducerToParticipant(roomId, participantId, producerId, opts) {
      const room = rooms.get(roomId);
      if (!room) return;
      const part = room.participants.get(participantId);
      if (part) part.producers.set(producerId, { id: producerId, ...opts });
    },
    async leaveRoom(participantId) {
      for (const room of rooms.values()) {
        room.participants.delete(participantId);
      }
    }
  };
}

function makeMockRouter() {
  return {
    async createPlainTransport(options) {
      const transport = {
        id: `transport-${Math.random().toString(36).slice(2, 9)}`,
        tuple: { localPort: Math.floor(10000 + Math.random() * 50000) },
        appData: {},
        async produce(params) {
          const producer = {
            id: `producer-${Math.random().toString(36).slice(2, 9)}`,
            kind: params.kind,
            close() {}
          };
          return producer;
        },
        close() {}
      };
      return transport;
    }
  };
}

function makeMockTransportManager() {
  return {
    transports: new Map()
  };
}

function makeMockNodeMediaServer() {
  const listeners = new Map();
  return {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    run() {},
    stop() {},
    getSession(id) {
      return {
        reject() {}
      };
    },
    _trigger(event, ...args) {
      const handlers = listeners.get(event) || [];
      for (const h of handlers) {
        try {
          h(...args);
        } catch (e) {
          // swallow
        }
      }
    },
    _listeners: listeners
  };
}

function makeMockFfmpeg() {
  const ff = {
    killed: false,
    stderr: { on() {} },
    on() {},
    kill(sig) {
      ff.killed = true;
    }
  };
  return ff;
}

// Patch require to inject mocks for node-media-server and child_process.
function installMocks(mockNms, mockSpawn) {
  const Module = require('module');
  const origReq = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'node-media-server') return mockNms;
    if (id === 'child_process') return { spawn: mockSpawn };
    return origReq.apply(this, arguments);
  };
  return () => { Module.prototype.require = origReq; };
}

// ── Test harness ────────────────────────────────────────────────────────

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

// ── Tests ───────────────────────────────────────────────────────────────

async function testParseStreamPathValid() {
  // _parseStreamPath is private, but we can test it via the class instance.
  const mockNms = function() { this.on = () => {}; this.run = () => {}; };
  const uninstall = installMocks(mockNms, () => makeMockFfmpeg());
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager: makeMockTransportManager(),
    channelStore: makeMockChannelStore(),
    roomManager: makeMockRoomManager(),
    nodeId: 'test-node'
  });

  const result = server._parseStreamPath('/live/test-key-123');
  assert.strictEqual(result.app, 'live');
  assert.strictEqual(result.streamKey, 'test-key-123');

  uninstall();
}

async function testParseStreamPathMalformed() {
  const mockNms = function() { this.on = () => {}; this.run = () => {}; };
  const uninstall = installMocks(mockNms, () => makeMockFfmpeg());
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager: makeMockTransportManager(),
    channelStore: makeMockChannelStore(),
    roomManager: makeMockRoomManager(),
    nodeId: 'test-node'
  });

  assert.strictEqual(server._parseStreamPath('/wrongapp/key'), null);
  assert.strictEqual(server._parseStreamPath('/live'), null);
  assert.strictEqual(server._parseStreamPath(''), null);

  uninstall();
}

async function testPrePublishKnownStreamKey() {
  const mockNms = makeMockNodeMediaServer();
  const uninstall = installMocks(
    function() { return mockNms; },
    () => makeMockFfmpeg()
  );
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const channels = new Map();
  channels.set('valid-key', { arn: 'arn:channel:123', streamKey: 'valid-key' });

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager: makeMockTransportManager(),
    channelStore: makeMockChannelStore(channels),
    roomManager: makeMockRoomManager(),
    nodeId: 'test-node'
  });
  server.start();

  // Trigger prePublish event.
  const prePublishPromise = new Promise((resolve) => {
    setTimeout(async () => {
      await server._onPrePublish('session-1', '/live/valid-key');
      resolve();
    }, 10);
  });

  await prePublishPromise;

  // Session should be registered.
  const session = server.sessions.get('/live/valid-key');
  assert.ok(session, 'session should exist');
  assert.strictEqual(session.channel.arn, 'arn:channel:123');

  server.stop();
  uninstall();
}

async function testPrePublishUnknownStreamKey() {
  const mockNms = makeMockNodeMediaServer();
  const uninstall = installMocks(
    function() { return mockNms; },
    () => makeMockFfmpeg()
  );
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager: makeMockTransportManager(),
    channelStore: makeMockChannelStore(), // empty store
    roomManager: makeMockRoomManager(),
    nodeId: 'test-node'
  });
  server.start();

  await server._onPrePublish('session-2', '/live/unknown-key');

  // Session should be deleted (rejected).
  assert.strictEqual(server.sessions.has('/live/unknown-key'), false);

  server.stop();
  uninstall();
}

async function testPostPublishCreatesRoomAndProducers() {
  const mockNms = makeMockNodeMediaServer();
  const spawnedFfmpegs = [];
  const mockSpawn = (cmd, args, opts) => {
    const ff = makeMockFfmpeg();
    spawnedFfmpegs.push({ cmd, args, ff });
    return ff;
  };

  const uninstall = installMocks(
    function() { return mockNms; },
    mockSpawn
  );
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const channels = new Map();
  channels.set('post-key', { arn: 'arn:channel:post', streamKey: 'post-key' });

  const roomManager = makeMockRoomManager();
  const transportManager = makeMockTransportManager();

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager,
    channelStore: makeMockChannelStore(channels),
    roomManager,
    meshPipeManager: null, // no fanout for this test
    nodeId: 'test-node'
  });
  server.start();

  // Simulate prePublish first to register session.
  await server._onPrePublish('session-3', '/live/post-key');

  // Simulate postPublish.
  await server._onPostPublish('session-3', '/live/post-key');

  // Room should be created.
  const room = roomManager.getRoom('arn:channel:post');
  assert.ok(room, 'room should exist');
  assert.ok(Object.keys(room.participants).length >= 1, 'room should have participant');

  // FFmpeg should be spawned.
  assert.strictEqual(spawnedFfmpegs.length, 1, 'ffmpeg should be spawned once');
  assert.strictEqual(spawnedFfmpegs[0].cmd, 'ffmpeg');

  // Session should have transports and producers.
  const session = server.sessions.get('/live/post-key');
  assert.ok(session.transports, 'session should have transports');
  assert.ok(session.producers, 'session should have producers');
  assert.ok(session.ffmpeg, 'session should have ffmpeg handle');

  server.stop();
  uninstall();
}

async function testDonePublishTearsDown() {
  const mockNms = makeMockNodeMediaServer();
  const spawnedFfmpegs = [];
  const mockSpawn = (cmd, args, opts) => {
    const ff = makeMockFfmpeg();
    spawnedFfmpegs.push({ cmd, args, ff });
    return ff;
  };

  const uninstall = installMocks(
    function() { return mockNms; },
    mockSpawn
  );
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const channels = new Map();
  channels.set('teardown-key', { arn: 'arn:channel:teardown', streamKey: 'teardown-key' });

  const roomManager = makeMockRoomManager();
  const transportManager = makeMockTransportManager();

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager,
    channelStore: makeMockChannelStore(channels),
    roomManager,
    meshPipeManager: null,
    nodeId: 'test-node'
  });
  server.start();

  await server._onPrePublish('session-4', '/live/teardown-key');
  await server._onPostPublish('session-4', '/live/teardown-key');

  // Before teardown: session, ffmpeg, transports exist.
  assert.ok(server.sessions.has('/live/teardown-key'));
  assert.strictEqual(spawnedFfmpegs.length, 1);
  assert.strictEqual(spawnedFfmpegs[0].ff.killed, false);

  // Trigger donePublish.
  server._onDonePublish('session-4', '/live/teardown-key');

  // After teardown: session gone, ffmpeg killed.
  assert.strictEqual(server.sessions.has('/live/teardown-key'), false);
  assert.strictEqual(spawnedFfmpegs[0].ff.killed, true);

  server.stop();
  uninstall();
}

async function testStopCleansUpAllSessions() {
  const mockNms = makeMockNodeMediaServer();
  const spawnedFfmpegs = [];
  const mockSpawn = (cmd, args, opts) => {
    const ff = makeMockFfmpeg();
    spawnedFfmpegs.push({ cmd, args, ff });
    return ff;
  };

  const uninstall = installMocks(
    function() { return mockNms; },
    mockSpawn
  );
  delete require.cache[require.resolve('../src/rtmp/RtmpIngestServer')];
  const RtmpIngestServer = require('../src/rtmp/RtmpIngestServer');

  const channels = new Map();
  channels.set('stop-key-1', { arn: 'arn:channel:stop1', streamKey: 'stop-key-1' });
  channels.set('stop-key-2', { arn: 'arn:channel:stop2', streamKey: 'stop-key-2' });

  const server = new RtmpIngestServer({
    port: 1935,
    router: makeMockRouter(),
    transportManager: makeMockTransportManager(),
    channelStore: makeMockChannelStore(channels),
    roomManager: makeMockRoomManager(),
    meshPipeManager: null,
    nodeId: 'test-node'
  });
  server.start();

  // Create two sessions.
  await server._onPrePublish('s1', '/live/stop-key-1');
  await server._onPostPublish('s1', '/live/stop-key-1');
  await server._onPrePublish('s2', '/live/stop-key-2');
  await server._onPostPublish('s2', '/live/stop-key-2');

  assert.strictEqual(server.sessions.size, 2);
  assert.strictEqual(spawnedFfmpegs.length, 2);

  // Stop should clean up all sessions.
  server.stop();

  assert.strictEqual(server.sessions.size, 0);
  assert.strictEqual(spawnedFfmpegs[0].ff.killed, true);
  assert.strictEqual(spawnedFfmpegs[1].ff.killed, true);

  uninstall();
}

// ── Main ────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== RtmpIngestServer lifecycle (hub#610) ===');
  const results = [];
  results.push(await runTest('_parseStreamPath: valid /live/<key>', testParseStreamPathValid));
  results.push(await runTest('_parseStreamPath: malformed paths return null', testParseStreamPathMalformed));
  results.push(await runTest('prePublish: known streamKey creates session', testPrePublishKnownStreamKey));
  results.push(await runTest('prePublish: unknown streamKey rejects', testPrePublishUnknownStreamKey));
  results.push(await runTest('postPublish: creates room, producers, spawns ffmpeg', testPostPublishCreatesRoomAndProducers));
  results.push(await runTest('donePublish: tears down session, kills ffmpeg', testDonePublishTearsDown));
  results.push(await runTest('stop: cleans up all sessions', testStopCleansUpAllSessions));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
