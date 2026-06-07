/**
 * Unit tests for cluster-event-stream — src/services/clusterEventStream.js.
 *
 * ClusterEventStream is the operator-facing socket.io fanout that powers
 * the admin Cluster dashboard's recent-events panel. It subscribes to
 * RoomManager / MeshPipeManager / ClusterAdapter.router / HlsMuxer
 * EventEmitter sources and republishes them as `cluster:event` messages
 * to the `dashboard` room (plus per-channel and per-node scoped rooms).
 *
 * Run: node test/services/cluster-event-stream.test.js
 */

'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const ClusterEventStream = require('../../src/services/clusterEventStream');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeFakeIo() {
  const emits = []; // ordered list of {room, event, payload}
  const io = {
    to(room) {
      return {
        emit(event, payload) {
          emits.push({ room, event, payload });
        },
      };
    },
  };
  return { io, emits };
}

function makeRouter() {
  // ClusterAdapter exposes a `.router` EventEmitter for ownership events.
  return new EventEmitter();
}

function makeFakeMeshPipeManager({ pipes, onEventCallbacks } = {}) {
  const mgr = {
    pipes: pipes || new Map(),
  };
  if (onEventCallbacks) {
    mgr.onEvent = (cb) => onEventCallbacks.push(cb);
  }
  return mgr;
}

function makeFakeHlsMuxer({ withOn = true } = {}) {
  if (!withOn) return {}; // bare object — should not be wired
  return new EventEmitter();
}

// Patch setInterval/clearInterval globally for one test. Returns a restore fn.
function stubTimers() {
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  const intervals = [];
  global.setInterval = (fn, ms) => {
    const token = { fn, ms, cleared: false };
    intervals.push(token);
    return token;
  };
  global.clearInterval = (token) => {
    if (token && typeof token === 'object') token.cleared = true;
  };
  return {
    intervals,
    restore() {
      global.setInterval = realSet;
      global.clearInterval = realClear;
    },
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// Construct a stream wired to nothing (no sources) so no timers / no
// EventEmitter wiring happens — used for tests that exercise _push /
// _makeEvent / getRecentEvents directly.
function makeBareStream(io) {
  return new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
}

// ---------------------------------------------------------------
// getRecentEvents — defensive copy
// ---------------------------------------------------------------

async function testGetRecentEventsReturnsCopy() {
  const { io } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'a' });
  stream._push({ type: 'b' });

  const snapshot = stream.getRecentEvents();
  assert.equal(snapshot.length, 2);
  // Mutate the returned array — internal buffer should not change.
  snapshot.push({ type: 'INJECTED' });
  snapshot.pop(); // remove 'b'
  snapshot.pop(); // remove 'a'

  const fresh = stream.getRecentEvents();
  assert.equal(fresh.length, 2, 'internal buffer must not be mutated by caller');
  assert.deepEqual(fresh.map((e) => e.type), ['a', 'b']);
}

// ---------------------------------------------------------------
// _push — buffer cap + scoped emission
// ---------------------------------------------------------------

async function testPushAppendsAndCapsAtBufferMax() {
  const { io } = makeFakeIo();
  const stream = makeBareStream(io);
  // BUFFER_MAX is 100 (constant in source).
  for (let i = 0; i < 105; i += 1) {
    stream._push({ type: `e${i}` });
  }
  const buf = stream.getRecentEvents();
  assert.equal(buf.length, 100, 'buffer must cap at BUFFER_MAX');
  // FIFO eviction: the oldest 5 (e0..e4) are dropped.
  assert.equal(buf[0].type, 'e5');
  assert.equal(buf[buf.length - 1].type, 'e104');
}

async function testPushEmitsDashboardRoom() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  const evt = { type: 'something', data: {} };
  stream._push(evt);

  const dashboardEmits = emits.filter((e) => e.room === 'dashboard');
  assert.equal(dashboardEmits.length, 1);
  assert.equal(dashboardEmits[0].event, 'cluster:event');
  assert.strictEqual(dashboardEmits[0].payload, evt);
}

async function testPushEmitsScopedChannelRoom_roomId() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'room.created', data: { roomId: 'r-1' } });
  const scoped = emits.filter((e) => e.room === 'dashboard:channel:r-1');
  assert.equal(scoped.length, 1, 'roomId triggers scoped channel emission');
}

async function testPushEmitsScopedChannelRoom_channelArn() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'producer.created', data: { channelArn: 'arn:42' } });
  const scoped = emits.filter((e) => e.room === 'dashboard:channel:arn:42');
  assert.equal(scoped.length, 1, 'channelArn triggers scoped channel emission');
}

async function testPushEmitsScopedChannelRoom_resourceId() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'ownership.claimed', data: { resourceId: 'res-7' } });
  const scoped = emits.filter((e) => e.room === 'dashboard:channel:res-7');
  assert.equal(scoped.length, 1, 'resourceId triggers scoped channel emission');
}

async function testPushPrefersRoomIdOverChannelArn() {
  // The source uses `roomId || channelArn || resourceId`, so when all are
  // present roomId wins. This locks in the precedence so a refactor that
  // accidentally inverts the chain shows up here.
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({
    type: 'producer.created',
    data: { roomId: 'r-A', channelArn: 'arn:B', resourceId: 'res-C' },
  });
  const scoped = emits.filter((e) => e.room.startsWith('dashboard:channel:'));
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].room, 'dashboard:channel:r-A');
}

async function testPushEmitsScopedNodeRoom() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'router.crashed', nodeId: 'sfu-3', data: {} });
  const scoped = emits.filter((e) => e.room === 'dashboard:node:sfu-3');
  assert.equal(scoped.length, 1, 'nodeId triggers scoped node emission');
}

async function testPushNoScopedEmitWhenAbsent() {
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'plain', data: {} });
  // Only the base dashboard room — no scoped channel/node emissions.
  assert.equal(emits.length, 1);
  assert.equal(emits[0].room, 'dashboard');
}

async function testPushNoScopedEmitWhenDataMissing() {
  // _push reads `event.data && (event.data.roomId || ...)` so a missing
  // data field must not throw.
  const { io, emits } = makeFakeIo();
  const stream = makeBareStream(io);
  stream._push({ type: 'no-data' });
  assert.equal(emits.length, 1);
  assert.equal(emits[0].room, 'dashboard');
}

// ---------------------------------------------------------------
// _makeEvent — shape + env-driven nodeId
// ---------------------------------------------------------------

async function testMakeEventDefaults() {
  const prev = process.env.NODE_ID;
  delete process.env.NODE_ID;
  try {
    const { io } = makeFakeIo();
    const stream = makeBareStream(io);
    const before = Date.now();
    const evt = stream._makeEvent('ping');
    const after = Date.now();
    assert.equal(evt.type, 'ping');
    assert.equal(evt.nodeId, 'unknown', "missing NODE_ID must fall back to 'unknown'");
    assert.equal(typeof evt.timestamp, 'number');
    assert.ok(evt.timestamp >= before && evt.timestamp <= after, 'timestamp must be Date.now()');
    assert.deepEqual(evt.data, {}, 'default data must be {}');
  } finally {
    if (prev === undefined) delete process.env.NODE_ID;
    else process.env.NODE_ID = prev;
  }
}

async function testMakeEventUsesNodeIdEnv() {
  const prev = process.env.NODE_ID;
  process.env.NODE_ID = 'sfu-test-7';
  try {
    const { io } = makeFakeIo();
    const stream = makeBareStream(io);
    const evt = stream._makeEvent('ping', { payload: 42 });
    assert.equal(evt.nodeId, 'sfu-test-7');
    assert.deepEqual(evt.data, { payload: 42 });
  } finally {
    if (prev === undefined) delete process.env.NODE_ID;
    else process.env.NODE_ID = prev;
  }
}

// ---------------------------------------------------------------
// _wire — RoomManager
// ---------------------------------------------------------------

async function testRoomManagerEventMapping() {
  // Every RoomManager EventEmitter event maps to a canonical cluster
  // event type. If a downstream refactor renames one, the dashboard
  // panel silently loses that event class. Pinning the mapping here.
  const cases = [
    { source: 'roomCreated', expected: 'room.created' },
    { source: 'roomClosed', expected: 'room.closed' },
    { source: 'participantJoined', expected: 'participant.joined' },
    { source: 'participantLeft', expected: 'participant.left' },
    { source: 'producerAdded', expected: 'producer.created' },
    { source: 'producerRemoved', expected: 'producer.closed' },
  ];

  for (const { source, expected } of cases) {
    const { io, emits } = makeFakeIo();
    const roomManager = new EventEmitter();
    const stream = new ClusterEventStream({
      io,
      roomManager,
      meshPipeManager: undefined,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });

    roomManager.emit(source, { marker: source });
    stream.stop();

    const dashboardEmit = emits.find((e) => e.room === 'dashboard');
    assert.ok(dashboardEmit, `dashboard emit must fire for ${source}`);
    assert.equal(
      dashboardEmit.payload.type,
      expected,
      `${source} must map to ${expected} (got ${dashboardEmit.payload.type})`
    );
    assert.deepEqual(dashboardEmit.payload.data, { marker: source });
  }
}

// ---------------------------------------------------------------
// _wire — MeshPipeManager (onEvent callback + poll loop)
// ---------------------------------------------------------------

async function testMeshPipeManagerOnEventWiring() {
  const { io, emits } = makeFakeIo();
  const onEventCallbacks = [];
  const meshPipeManager = makeFakeMeshPipeManager({ onEventCallbacks });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop(); // we only care about onEvent wiring + initial registration here

  assert.equal(onEventCallbacks.length, 1, 'onEvent must be registered exactly once');
  // Trigger the callback with a typed event.
  onEventCallbacks[0]({ type: 'pipe.degraded', data: { reason: 'rtt' } });
  const degradedEmit = emits.find((e) => e.payload && e.payload.type === 'pipe.degraded');
  assert.ok(degradedEmit, 'typed pipe event must propagate as-is');
  assert.deepEqual(degradedEmit.payload.data, { reason: 'rtt' });
}

async function testMeshPipeManagerOnEventDefaultsType() {
  // If a pipe-manager callback fires without a `.type`, the stream
  // labels it `pipe.established` (the dominant case at first wire).
  const { io, emits } = makeFakeIo();
  const onEventCallbacks = [];
  const meshPipeManager = makeFakeMeshPipeManager({ onEventCallbacks });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop();

  onEventCallbacks[0]({ data: { pipeId: 'pX' } });
  const evt = emits.find((e) => e.room === 'dashboard');
  assert.ok(evt);
  assert.equal(evt.payload.type, 'pipe.established');
  assert.deepEqual(evt.payload.data, { pipeId: 'pX' });
}

async function testMeshPipeManagerOnEventNoDataField() {
  // No .data and no .type → defaults to pipe.established with the
  // raw event object as data (so operators still see *something*).
  const { io, emits } = makeFakeIo();
  const onEventCallbacks = [];
  const meshPipeManager = makeFakeMeshPipeManager({ onEventCallbacks });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop();

  const raw = { pipeId: 'pY' };
  onEventCallbacks[0](raw);
  const evt = emits.find((e) => e.room === 'dashboard');
  assert.ok(evt);
  assert.equal(evt.payload.type, 'pipe.established');
  // Source: `evt.data || evt` — with no .data, the raw event is used.
  assert.deepEqual(evt.payload.data, raw);
}

async function testMeshPipeManagerPollAddedPipes() {
  const { io, emits } = makeFakeIo();
  const pipes = new Map();
  const meshPipeManager = makeFakeMeshPipeManager({ pipes });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop(); // disable real timer; we call _pollPipes directly

  pipes.set('pipe-1', { foo: 1 });
  pipes.set('pipe-2', { foo: 2 });
  stream._pollPipes(meshPipeManager);

  const established = emits
    .filter((e) => e.room === 'dashboard' && e.payload.type === 'pipe.established')
    .map((e) => e.payload.data.pipeId);
  assert.deepEqual(established.sort(), ['pipe-1', 'pipe-2']);
}

async function testMeshPipeManagerPollRemovedPipes() {
  const { io, emits } = makeFakeIo();
  const pipes = new Map([['pipe-A', { foo: 1 }]]);
  const meshPipeManager = makeFakeMeshPipeManager({ pipes });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop();

  // First poll: pipe-A added.
  stream._pollPipes(meshPipeManager);
  // Second poll: pipe-A removed.
  pipes.delete('pipe-A');
  stream._pollPipes(meshPipeManager);

  const broken = emits.filter(
    (e) => e.room === 'dashboard' && e.payload.type === 'pipe.broken'
  );
  assert.equal(broken.length, 1);
  assert.equal(broken[0].payload.data.pipeId, 'pipe-A');
}

async function testMeshPipeManagerPollNoChangeBetweenPolls() {
  // After the snapshot stabilizes, a poll over the same set must not
  // re-emit pipe.established for already-known pipes.
  const { io, emits } = makeFakeIo();
  const pipes = new Map([['pipe-X', { foo: 1 }]]);
  const meshPipeManager = makeFakeMeshPipeManager({ pipes });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop();

  stream._pollPipes(meshPipeManager); // captures pipe-X as added
  const baselineCount = emits.length;
  stream._pollPipes(meshPipeManager); // no change
  stream._pollPipes(meshPipeManager); // no change
  assert.equal(emits.length, baselineCount, 'idle polls must not re-emit');
}

async function testMeshPipeManagerPollGuardsMissingPipes() {
  const { io } = makeFakeIo();
  const meshPipeManager = makeFakeMeshPipeManager({});
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer: undefined,
  });
  stream.stop();

  // pipes: undefined
  stream._pollPipes({ pipes: undefined });
  // pipes lacks .keys()
  stream._pollPipes({ pipes: { foo: 1 } });
  // No throw, no state change — good.
}

// ---------------------------------------------------------------
// _wire — ClusterAdapter.router (ownership events)
// ---------------------------------------------------------------

async function testClusterAdapterClaimed() {
  const { io, emits } = makeFakeIo();
  const router = makeRouter();
  const clusterAdapter = { router };
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter,
    hlsMuxer: undefined,
  });
  stream.stop();

  router.emit('resource:claimed', { resourceId: 'res-1', ownerNodeId: 'sfu-a' });
  const evt = emits.find((e) => e.payload && e.payload.type === 'ownership.claimed');
  assert.ok(evt);
  assert.deepEqual(evt.payload.data, { resourceId: 'res-1', ownerNodeId: 'sfu-a' });
}

async function testClusterAdapterReleased() {
  const { io, emits } = makeFakeIo();
  const router = makeRouter();
  const clusterAdapter = { router };
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter,
    hlsMuxer: undefined,
  });
  stream.stop();

  router.emit('resource:released', { resourceId: 'res-2', ownerNodeId: 'sfu-b' });
  const evt = emits.find((e) => e.payload && e.payload.type === 'ownership.released');
  assert.ok(evt);
  assert.deepEqual(evt.payload.data, { resourceId: 'res-2', ownerNodeId: 'sfu-b' });
  assert.equal(evt.payload.data.orphaned, undefined, 'plain release must not set orphaned');
}

async function testClusterAdapterOrphanedFlagsOrphan() {
  const { io, emits } = makeFakeIo();
  const router = makeRouter();
  const clusterAdapter = { router };
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter,
    hlsMuxer: undefined,
  });
  stream.stop();

  router.emit('resource:orphaned', { resourceId: 'res-3', ownerNodeId: 'sfu-c' });
  const evt = emits.find((e) => e.payload && e.payload.type === 'ownership.released');
  assert.ok(evt);
  assert.equal(evt.payload.data.orphaned, true, 'orphan must set orphaned:true');
  assert.equal(evt.payload.data.resourceId, 'res-3');
  assert.equal(evt.payload.data.ownerNodeId, 'sfu-c');
}

async function testClusterAdapterEntityIdFallback() {
  // Earlier ResourceRouter shapes used `entityId` instead of `resourceId`.
  // The stream falls back so old + new handle shapes both surface a
  // useful identifier in the dashboard. Locking the fallback here.
  const { io, emits } = makeFakeIo();
  const router = makeRouter();
  const clusterAdapter = { router };
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter,
    hlsMuxer: undefined,
  });
  stream.stop();

  router.emit('resource:claimed', { entityId: 'ent-9', ownerNodeId: 'sfu-z' });
  const evt = emits.find((e) => e.payload && e.payload.type === 'ownership.claimed');
  assert.ok(evt);
  assert.equal(evt.payload.data.resourceId, 'ent-9', 'entityId must populate resourceId');
}

async function testClusterAdapterNoRouterGuard() {
  // ClusterAdapter present but without a `.router` property — must not
  // throw. This covers the partial-bootstrap window where the adapter
  // is constructed but the router is not yet attached.
  const { io } = makeFakeIo();
  const clusterAdapter = {}; // no .router
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter,
    hlsMuxer: undefined,
  });
  stream.stop();
  // No throw — pass.
  assert.ok(stream instanceof ClusterEventStream);
}

// ---------------------------------------------------------------
// _wire — HlsMuxer
// ---------------------------------------------------------------

async function testHlsMuxerStartedStoppedMapping() {
  const { io, emits } = makeFakeIo();
  const hlsMuxer = makeFakeHlsMuxer();
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer,
  });
  stream.stop();

  hlsMuxer.emit('hlsStarted', { channelArn: 'arn:hls:1' });
  hlsMuxer.emit('hlsStopped', { channelArn: 'arn:hls:1' });

  const started = emits.find((e) => e.payload && e.payload.type === 'hls.started');
  const stopped = emits.find((e) => e.payload && e.payload.type === 'hls.stopped');
  assert.ok(started, 'hlsStarted must map to hls.started');
  assert.ok(stopped, 'hlsStopped must map to hls.stopped');
  assert.deepEqual(started.payload.data, { channelArn: 'arn:hls:1' });
  assert.deepEqual(stopped.payload.data, { channelArn: 'arn:hls:1' });
}

async function testHlsMuxerWithoutOnIsSkipped() {
  // hlsMuxer truthy but lacks `.on` (e.g. a stub returned during a
  // failed muxer init) — must not throw during _wire.
  const { io } = makeFakeIo();
  const hlsMuxer = makeFakeHlsMuxer({ withOn: false });
  const stream = new ClusterEventStream({
    io,
    roomManager: undefined,
    meshPipeManager: undefined,
    transportManager: undefined,
    clusterAdapter: undefined,
    hlsMuxer,
  });
  stream.stop();
  assert.ok(stream instanceof ClusterEventStream);
}

// ---------------------------------------------------------------
// _wire — missing-source guards
// ---------------------------------------------------------------

async function testAllSourcesUndefinedDoesNotThrow() {
  const { io } = makeFakeIo();
  const stream = makeBareStream(io);
  assert.ok(stream instanceof ClusterEventStream);
  // No timer started when meshPipeManager absent.
  assert.equal(stream._pollTimer, null, 'no poll timer when meshPipeManager absent');
  stream.stop(); // idempotent on bare stream
}

async function testMeshPipeManagerWithoutOnEventStillPolls() {
  // The onEvent callback is optional; the poll loop must still run.
  const { io } = makeFakeIo();
  const timers = stubTimers();
  try {
    const pipes = new Map();
    const meshPipeManager = { pipes }; // no .onEvent
    const stream = new ClusterEventStream({
      io,
      roomManager: undefined,
      meshPipeManager,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });
    assert.equal(timers.intervals.length, 1, 'a poll timer must still start');
    stream.stop();
  } finally {
    timers.restore();
  }
}

// ---------------------------------------------------------------
// Polling lifecycle — setInterval / clearInterval contract
// ---------------------------------------------------------------

async function testPollTimerInterval3000ms() {
  const { io } = makeFakeIo();
  const timers = stubTimers();
  try {
    const pipes = new Map();
    const meshPipeManager = makeFakeMeshPipeManager({ pipes });
    const stream = new ClusterEventStream({
      io,
      roomManager: undefined,
      meshPipeManager,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });
    assert.equal(timers.intervals.length, 1, 'exactly one poll timer must be started');
    assert.equal(timers.intervals[0].ms, 3000, 'PIPE_POLL_INTERVAL must remain 3000ms');
    // Verify the timer fires _pollPipes when invoked.
    pipes.set('pipe-fire', {});
    timers.intervals[0].fn();
    const buf = stream.getRecentEvents();
    assert.ok(buf.some((e) => e.type === 'pipe.established' && e.data.pipeId === 'pipe-fire'));
    stream.stop();
  } finally {
    timers.restore();
  }
}

async function testStopClearsPollTimer() {
  const { io } = makeFakeIo();
  const timers = stubTimers();
  try {
    const meshPipeManager = makeFakeMeshPipeManager({ pipes: new Map() });
    const stream = new ClusterEventStream({
      io,
      roomManager: undefined,
      meshPipeManager,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });
    assert.equal(timers.intervals.length, 1);
    const token = timers.intervals[0];
    assert.equal(token.cleared, false);
    stream.stop();
    assert.equal(token.cleared, true, 'stop() must clearInterval the poll timer');
    assert.equal(stream._pollTimer, null, 'stop() must null the timer handle');
  } finally {
    timers.restore();
  }
}

async function testStopIsIdempotent() {
  const { io } = makeFakeIo();
  const timers = stubTimers();
  try {
    const meshPipeManager = makeFakeMeshPipeManager({ pipes: new Map() });
    const stream = new ClusterEventStream({
      io,
      roomManager: undefined,
      meshPipeManager,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });
    stream.stop();
    stream.stop();
    stream.stop();
    // Reached without throwing — pass.
    assert.equal(stream._pollTimer, null);
  } finally {
    timers.restore();
  }
}

async function testStopOnStreamWithoutTimerIsNoop() {
  // Stream constructed without a meshPipeManager has no timer, so
  // stop() must be a no-op (no clearInterval call against null).
  const { io } = makeFakeIo();
  const timers = stubTimers();
  try {
    const stream = makeBareStream(io);
    assert.equal(stream._pollTimer, null);
    stream.stop();
    // No interval was ever started; clearInterval shouldn't have been
    // called either way (no token had .cleared=true).
    assert.equal(timers.intervals.length, 0);
  } finally {
    timers.restore();
  }
}

// ---------------------------------------------------------------
// Cross-cutting: an _push during a polled add still routes scoped
// (nodeId comes from _makeEvent, not from the pipe data).
// ---------------------------------------------------------------

async function testPolledPipeEventCarriesNodeId() {
  const prev = process.env.NODE_ID;
  process.env.NODE_ID = 'sfu-poll';
  const { io, emits } = makeFakeIo();
  try {
    const pipes = new Map();
    const meshPipeManager = makeFakeMeshPipeManager({ pipes });
    const stream = new ClusterEventStream({
      io,
      roomManager: undefined,
      meshPipeManager,
      transportManager: undefined,
      clusterAdapter: undefined,
      hlsMuxer: undefined,
    });
    stream.stop();
    pipes.set('pipe-Q', {});
    stream._pollPipes(meshPipeManager);

    // dashboard emit + dashboard:node:sfu-poll scoped emit
    const nodeScoped = emits.filter((e) => e.room === 'dashboard:node:sfu-poll');
    assert.equal(nodeScoped.length, 1, 'polled pipe event must scope to its NODE_ID');
  } finally {
    if (prev === undefined) delete process.env.NODE_ID;
    else process.env.NODE_ID = prev;
  }
}

// ---------------------------------------------------------------
// Runner
// ---------------------------------------------------------------

(async () => {
  console.log('cluster-event-stream.test.js');
  await runTest('getRecentEvents returns defensive copy', testGetRecentEventsReturnsCopy);
  await runTest('_push appends and caps at BUFFER_MAX (100)', testPushAppendsAndCapsAtBufferMax);
  await runTest('_push emits to dashboard room', testPushEmitsDashboardRoom);
  await runTest('_push emits scoped channel room for roomId', testPushEmitsScopedChannelRoom_roomId);
  await runTest('_push emits scoped channel room for channelArn', testPushEmitsScopedChannelRoom_channelArn);
  await runTest('_push emits scoped channel room for resourceId', testPushEmitsScopedChannelRoom_resourceId);
  await runTest('_push roomId beats channelArn beats resourceId', testPushPrefersRoomIdOverChannelArn);
  await runTest('_push emits scoped node room when nodeId set', testPushEmitsScopedNodeRoom);
  await runTest('_push omits scoped emit when no ids present', testPushNoScopedEmitWhenAbsent);
  await runTest('_push does not throw when event.data is missing', testPushNoScopedEmitWhenDataMissing);
  await runTest('_makeEvent defaults (no NODE_ID, no data)', testMakeEventDefaults);
  await runTest('_makeEvent uses NODE_ID env', testMakeEventUsesNodeIdEnv);
  await runTest('RoomManager event mapping (6 events)', testRoomManagerEventMapping);
  await runTest('MeshPipeManager onEvent typed event passes through', testMeshPipeManagerOnEventWiring);
  await runTest('MeshPipeManager onEvent default type is pipe.established', testMeshPipeManagerOnEventDefaultsType);
  await runTest('MeshPipeManager onEvent falls back to raw event as data', testMeshPipeManagerOnEventNoDataField);
  await runTest('pollPipes detects added pipes', testMeshPipeManagerPollAddedPipes);
  await runTest('pollPipes detects removed pipes', testMeshPipeManagerPollRemovedPipes);
  await runTest('pollPipes idempotent when set unchanged', testMeshPipeManagerPollNoChangeBetweenPolls);
  await runTest('pollPipes guards missing/invalid pipes map', testMeshPipeManagerPollGuardsMissingPipes);
  await runTest('ClusterAdapter resource:claimed → ownership.claimed', testClusterAdapterClaimed);
  await runTest('ClusterAdapter resource:released → ownership.released', testClusterAdapterReleased);
  await runTest('ClusterAdapter resource:orphaned → ownership.released with orphaned:true', testClusterAdapterOrphanedFlagsOrphan);
  await runTest('ClusterAdapter handle.entityId fallback', testClusterAdapterEntityIdFallback);
  await runTest('ClusterAdapter without .router does not throw', testClusterAdapterNoRouterGuard);
  await runTest('HlsMuxer hlsStarted/hlsStopped mapping', testHlsMuxerStartedStoppedMapping);
  await runTest('HlsMuxer without .on is skipped (no throw)', testHlsMuxerWithoutOnIsSkipped);
  await runTest('No-sources construction does not throw or start timer', testAllSourcesUndefinedDoesNotThrow);
  await runTest('MeshPipeManager without onEvent still starts poll timer', testMeshPipeManagerWithoutOnEventStillPolls);
  await runTest('poll timer interval is 3000ms and fires _pollPipes', testPollTimerInterval3000ms);
  await runTest('stop() clears the poll timer and nulls the handle', testStopClearsPollTimer);
  await runTest('stop() is idempotent', testStopIsIdempotent);
  await runTest('stop() on stream with no timer is a no-op', testStopOnStreamWithoutTimerIsNoop);
  await runTest('polled pipe event scopes to NODE_ID room', testPolledPipeEventCarriesNodeId);

  if (process.exitCode) {
    console.error('cluster-event-stream.test.js — FAIL');
  } else {
    console.log('cluster-event-stream.test.js — ok');
  }
})();
