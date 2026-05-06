/**
 * Unit tests for SrtIngestServer (hub#902).
 *
 * SrtIngestServer handles SRT ingest via FFmpeg bridge (259 LOC).
 * These tests cover:
 *  - Constructor config (port, announced IP)
 *  - start() and stop() lifecycle
 *  - startStream() session creation and channel resolution
 *  - _teardown() cleanup (FFmpeg termination, transport/producer cleanup)
 *  - getSessions() active session listing
 *  - Error handling: unknown streamKey, channel resolution failure
 *
 * All tests use mocked dependencies — no real FFmpeg, SRT server, or network.
 */

'use strict';

const assert = require('assert');
const SrtIngestServer = require('../../src/srt/SrtIngestServer');

function mockRouter() {
  return {
    createPlainTransport: async (opts) => {
      const transport = {
        id: `transport_${Math.random()}`,
        tuple: { localPort: Math.floor(40000 + Math.random() * 1000) },
        appData: {},
        produce: async (params) => {
          const producer = {
            id: `producer_${Math.random()}`,
            kind: params.kind,
            close: () => {},
          };
          return producer;
        },
        close: () => {},
      };
      return transport;
    },
  };
}

function mockTransportManager() {
  return {
    transports: new Map(),
  };
}

function mockChannelStore(channels = {}) {
  return {
    resolveByKey: async (streamKey) => channels[streamKey] || null,
  };
}

function mockRoomManager() {
  const rooms = new Map();
  return {
    rooms,
    getRoom: (roomId) => {
      const room = rooms.get(roomId);
      if (!room) return null;
      return { ...room, participants: Object.fromEntries(room.participants) };
    },
    createRoom: async ({ roomId }) => {
      const room = { id: roomId, participants: new Map() };
      rooms.set(roomId, room);
      return { ...room, participants: Object.fromEntries(room.participants) };
    },
    joinRoom: async (roomId, participantId, opts) => {
      const room = rooms.get(roomId);
      if (room && !room.participants.has(participantId)) {
        room.participants.set(participantId, { id: participantId, producers: new Map(), ...opts });
      }
    },
    addProducerToParticipant: async (roomId, participantId, producerId, opts) => {
      const room = rooms.get(roomId);
      if (!room) return;
      const part = room.participants.get(participantId);
      if (part) part.producers.set(producerId, { id: producerId, ...opts });
    },
    leaveRoom: async (participantId) => {
      for (const room of rooms.values()) {
        room.participants.delete(participantId);
      }
    },
  };
}

function mockMeshPipeManager() {
  return {
    fanOutProducer: async () => {},
  };
}

function mockFfmpegProcess() {
  return {
    stderr: {
      on: () => {},
    },
    on: (event, handler) => {
      // Store handler for later invocation
      if (!mockFfmpegProcess._handlers) mockFfmpegProcess._handlers = {};
      mockFfmpegProcess._handlers[event] = handler;
    },
    kill: () => {},
    killed: false,
  };
}

// Mock child_process.spawn
const originalSpawn = require('child_process').spawn;
let spawnMock = null;

function setupSpawnMock(behavior) {
  spawnMock = behavior || mockFfmpegProcess;
  require('child_process').spawn = () => spawnMock();
}

function teardownSpawnMock() {
  require('child_process').spawn = originalSpawn;
  spawnMock = null;
}

// Test: constructor sets defaults
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  assert.strictEqual(server.port, 9710);
  assert.ok(server.announcedIp);
  assert.strictEqual(server.sessions.size, 0);
  assert.strictEqual(server.listener, null);
}

// Test: constructor accepts custom port and announcedIp
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    port: 9999,
    announcedIp: '10.0.0.1',
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  assert.strictEqual(server.port, 9999);
  assert.strictEqual(server.announcedIp, '10.0.0.1');
}

// Test: start() marks listener as started
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  server.start();
  assert.ok(server.listener);
  assert.strictEqual(server.listener.port, 9710);
  assert.strictEqual(server.listener.mode, 'on-demand');
}

// Test: start() is idempotent
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  server.start();
  const firstListener = server.listener;
  server.start();
  assert.strictEqual(server.listener, firstListener);
}

// Test: stop() cleans up sessions and resets listener
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  server.start();

  // Simulate active session
  (async () => {
    await server.startStream('key123');
    assert.strictEqual(server.sessions.size, 1);

    server.stop();
    assert.strictEqual(server.sessions.size, 0);
    assert.strictEqual(server.listener, null);
  })();

  teardownSpawnMock();
}

// Test: startStream() throws for unknown streamKey
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  try {
    await server.startStream('unknown-key');
    assert.fail('Expected error for unknown streamKey');
  } catch (err) {
    assert.ok(err.message.includes('unknown streamKey'));
  }
})();

// Test: startStream() creates session with channel resolution
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');

  assert.strictEqual(server.sessions.size, 1);
  const session = server.sessions.get('key123');
  assert.ok(session);
  assert.strictEqual(session.channel.arn, 'arn:channel:123');
  assert.ok(session.participantId.startsWith('srt-'));
  assert.strictEqual(session.producers.length, 2); // video + audio
  assert.strictEqual(session.transports.length, 2);
  assert.ok(session.ffmpeg);

  teardownSpawnMock();
})();

// Test: startStream() warns if session already active
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');
  assert.strictEqual(server.sessions.size, 1);

  // Second call should warn and not duplicate
  await server.startStream('key123');
  assert.strictEqual(server.sessions.size, 1);

  teardownSpawnMock();
})();

// Test: getSessions() returns active sessions
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({
    'key123': { arn: 'arn:channel:123' },
    'key456': { arn: 'arn:channel:456' },
  });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');
  await server.startStream('key456');

  const sessions = server.getSessions();
  assert.strictEqual(sessions.length, 2);
  assert.ok(sessions.some(s => s.streamKey === 'key123' && s.arn === 'arn:channel:123'));
  assert.ok(sessions.some(s => s.streamKey === 'key456' && s.arn === 'arn:channel:456'));
  assert.ok(sessions[0].participantId);
  assert.ok(sessions[0].startedAt instanceof Date);

  teardownSpawnMock();
})();

// Test: getSessions() returns empty array when no active sessions
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  const sessions = server.getSessions();
  assert.strictEqual(sessions.length, 0);
}

// Test: _teardown() removes session and closes resources
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');
  assert.strictEqual(server.sessions.size, 1);

  const session = server.sessions.get('key123');
  assert.ok(session.ffmpeg);
  assert.strictEqual(session.transports.length, 2);
  assert.strictEqual(session.producers.length, 2);

  server._teardown('key123', 'test cleanup');

  // Verify cleanup
  assert.strictEqual(server.sessions.size, 0);
  assert.ok(!server.sessions.has('key123'));

  teardownSpawnMock();
})();

// Test: _teardown() handles missing session gracefully
{
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore();
  const roomManager = mockRoomManager();

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
  });

  // Should not throw
  server._teardown('nonexistent-key', 'test');
  assert.strictEqual(server.sessions.size, 0);
}

// Test: startStream() creates room if not exists
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');

  const room = roomManager.getRoom('arn:channel:123');
  assert.ok(room);
  assert.ok(Object.keys(room.participants).length > 0);

  const session = server.sessions.get('key123');
  const participant = room.participants[session.participantId];
  assert.ok(participant);
  assert.strictEqual(participant.metadata.source, 'srt');
  assert.strictEqual(participant.metadata.isPiped, false);

  teardownSpawnMock();
})();

// Test: startStream() registers producers in room participant
(async () => {
  const router = mockRouter();
  const transportManager = mockTransportManager();
  const channelStore = mockChannelStore({ 'key123': { arn: 'arn:channel:123' } });
  const roomManager = mockRoomManager();
  const meshPipeManager = mockMeshPipeManager();

  setupSpawnMock(() => mockFfmpegProcess());

  const server = new SrtIngestServer({
    router,
    transportManager,
    channelStore,
    roomManager,
    meshPipeManager,
    nodeId: 'node-1',
  });

  await server.startStream('key123');

  const session = server.sessions.get('key123');
  const room = roomManager.getRoom('arn:channel:123');
  const participant = room.participants[session.participantId];

  assert.strictEqual(participant.producers.size, 2); // video + audio
  const producerKinds = Array.from(participant.producers.values()).map(p => p.kind);
  assert.ok(producerKinds.includes('video'));
  assert.ok(producerKinds.includes('audio'));

  teardownSpawnMock();
})();

console.log('SrtIngestServer.test.js: passed');
