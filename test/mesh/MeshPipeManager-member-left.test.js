/**
 * MeshPipeManager — member:left outer-map cleanup (Wave 8 Stream 8.4)
 *
 * Verifies that when a cluster peer emits `member:left`, MeshPipeManager:
 *   1. Calls _teardownPipesForNode for the departed nodeId.
 *   2. Does NOT tear down pipes belonging to other nodes.
 *   3. Removes the member:left listener cleanly when stop() is called.
 *   4. Handles concurrent / double-fired member:left without crashing.
 *
 * Tests use node:test. No mediasoup workers, no Redis — all coordination,
 * transport, and messaging objects are in-process mocks.
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const MeshPipeManager = require('../../src/mesh/MeshPipeManager');

// ─── Mock builders ──────────────────────────────────────────────────────────

function makeMockTransportManager() {
  let seq = 0;
  const pipeTransports = new Map();
  const closedTransports = new Set();
  const producers = new Map();

  return {
    async createPipeTransport() {
      seq += 1;
      const tid = `t-${seq}`;
      const closeHandlers = [];
      const transport = {
        id: tid,
        closed: false,
        close() {
          this.closed = true;
          closedTransports.add(tid);
          for (const cb of closeHandlers) cb();
        },
        observer: { once(ev, cb) { if (ev === 'close') closeHandlers.push(cb); } },
        async consume({ producerId }) {
          return {
            id: `cons-${tid}-${producerId}`,
            kind: 'video',
            rtpParameters: { codecs: [] },
            producerPaused: false,
          };
        },
      };
      pipeTransports.set(tid, { transport, ip: '10.0.0.1', port: 40000 + seq });
      return { id: tid, ip: '10.0.0.1', port: 40000 + seq, srtpParameters: null };
    },
    async connectPipeTransport() { return true; },
    getPipeTransport(tid) { return pipeTransports.get(tid); },
    getProducer(pid) { return producers.get(pid) || null; },
    pipeTransports,
    _closedTransports: closedTransports,
    _producers: producers,
  };
}

function makeMockPeerMessaging() {
  return {
    requestPeer: async (peerId, topic) => {
      if (topic === 'mesh.pipe.handshake') return { ip: '10.0.0.2', port: 41000, srtpParameters: null };
      if (topic === 'mesh.pipe.produce') return { id: `piped-${peerId}` };
      return null;
    },
    sendToPeer: async () => {},
  };
}

function makeMockCoordination(members = []) {
  return {
    isConnected: () => true,
    getMembers: async () => members.slice(),
    getMember: async (id) => members.find((m) => m.id === id) || null,
  };
}

/** A minimal EventEmitter that looks like distributed-core's ClusterManager. */
function makeClusterManager() {
  return new EventEmitter();
}

function buildManager(overrides = {}) {
  const nodeId = overrides.nodeId || 'sfu-self';
  const members = overrides.members || [{ id: nodeId }];
  const coordination = overrides.coordination || makeMockCoordination(members);
  const transportManager = overrides.transportManager || makeMockTransportManager();
  const peerMessaging = overrides.peerMessaging || makeMockPeerMessaging();
  const mgr = new MeshPipeManager({
    nodeId,
    router: { id: 'router-1' },
    transportManager,
    redisMesh: null,
    coordination,
    listenIp: '10.0.0.1',
    announcedIp: '10.0.0.1',
    peerMessaging,
    peerDispatcher: overrides.peerDispatcher || null,
    roomMembership: overrides.roomMembership || null,
  });
  return { mgr, transportManager, peerMessaging, coordination };
}

/**
 * Pre-seed a pipe entry so tests can verify teardown without doing a real
 * handshake.
 */
function seedPipe(mgr, remoteId, transportId) {
  mgr.pipes.set(remoteId, {
    localTransportId: transportId,
    remoteHost: null,
    remotePort: null,
    failures: 0,
  });
  if (!mgr.transportManager.pipeTransports.has(transportId)) {
    const closedSet = mgr.transportManager._closedTransports;
    mgr.transportManager.pipeTransports.set(transportId, {
      transport: {
        id: transportId,
        closed: false,
        close() { this.closed = true; if (closedSet) closedSet.add(transportId); },
        observer: { once() {} },
      },
    });
  }
}

/**
 * Pre-seed a pipedProducer record (simulates handleRemoteProduce having
 * already run).
 */
function seedPipedProducer(mgr, producerId, sourceNodeId, roomId) {
  const info = { sourceNodeId, originalProducerId: producerId, kind: 'video', roomId, participantId: 'p' };
  mgr.pipedProducers.set(producerId, info);

  let arnSet = mgr._pipedByArn.get(roomId);
  if (!arnSet) { arnSet = new Set(); mgr._pipedByArn.set(roomId, arnSet); }
  arnSet.add(producerId);

  // Also plant in transportManager._producers so _teardownPipesForNode can
  // call getProducer() and attempt live.close().
  const closedFlag = { closed: false };
  closedFlag.close = () => { closedFlag.closed = true; };
  mgr.transportManager._producers.set(producerId, closedFlag);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('MeshPipeManager member:left teardown', () => {
  // ── 1. Synthetic member:left triggers teardown for that nodeId ─────────────
  it('member:left event tears down pipe and piped producers for the departed node', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    mgr.setClusterManager(cm);

    const remoteId = 'pod-gone';
    const arn = 'arn:room:test';
    seedPipe(mgr, remoteId, 't-gone');
    seedPipedProducer(mgr, 'pp-1', remoteId, arn);
    seedPipedProducer(mgr, 'pp-2', remoteId, arn);

    // Confirm initial state
    assert.ok(mgr.pipes.has(remoteId), 'pipe must exist before event');
    assert.ok(mgr.pipedProducers.has('pp-1'), 'piped producer pp-1 must exist before event');
    assert.ok(mgr.pipedProducers.has('pp-2'), 'piped producer pp-2 must exist before event');

    // Fire the event
    cm.emit('member:left', remoteId);

    // Pipe must be gone
    assert.strictEqual(mgr.pipes.has(remoteId), false, 'pipe must be removed after member:left');
    // Piped producers for that node must be gone
    assert.strictEqual(mgr.pipedProducers.has('pp-1'), false, 'pp-1 must be removed');
    assert.strictEqual(mgr.pipedProducers.has('pp-2'), false, 'pp-2 must be removed');
    // Secondary ARN index must also be cleared
    assert.strictEqual(
      mgr._pipedByArn.has(arn), false,
      '_pipedByArn must not retain empty set for arn after cleanup'
    );
  });

  // ── 2. Pipes for OTHER nodes are NOT torn down ─────────────────────────────
  it('member:left for pod-A does not disturb pipes or producers for pod-B', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    mgr.setClusterManager(cm);

    seedPipe(mgr, 'pod-A', 't-a');
    seedPipe(mgr, 'pod-B', 't-b');
    seedPipedProducer(mgr, 'pp-a1', 'pod-A', 'arn:room:a');
    seedPipedProducer(mgr, 'pp-b1', 'pod-B', 'arn:room:b');

    cm.emit('member:left', 'pod-A');

    // pod-A gone
    assert.strictEqual(mgr.pipes.has('pod-A'), false, 'pod-A pipe must be removed');
    assert.strictEqual(mgr.pipedProducers.has('pp-a1'), false, 'pp-a1 must be removed');

    // pod-B untouched
    assert.ok(mgr.pipes.has('pod-B'), 'pod-B pipe must NOT be removed');
    assert.ok(mgr.pipedProducers.has('pp-b1'), 'pp-b1 must NOT be removed');
    assert.ok(mgr._pipedByArn.has('arn:room:b'), '_pipedByArn for pod-B arn must be intact');
  });

  // ── 3. stop() removes the listener (no dangling subscriptions) ────────────
  it('stop() removes the member:left listener — no callbacks fire after stop', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    mgr.setClusterManager(cm);

    seedPipe(mgr, 'pod-X', 't-x');

    // stop() removes the listener
    mgr.stop();
    assert.strictEqual(cm.listenerCount('member:left'), 0, 'listener count must be 0 after stop()');

    // Firing the event after stop must not touch the manager's state
    cm.emit('member:left', 'pod-X');
    assert.ok(mgr.pipes.has('pod-X'), 'pipe must still exist — handler fired after stop() would be a leak');
  });

  // ── 4. Concurrent / double-fired member:left does not crash ───────────────
  it('double-fired member:left for the same nodeId is safe (idempotent)', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    mgr.setClusterManager(cm);

    seedPipe(mgr, 'pod-double', 't-double');
    seedPipedProducer(mgr, 'pp-d1', 'pod-double', 'arn:room:double');

    // First event: normal teardown
    assert.doesNotThrow(() => cm.emit('member:left', 'pod-double'));

    // Second event on same nodeId: maps are already empty, must not throw
    assert.doesNotThrow(() => cm.emit('member:left', 'pod-double'),
      'second member:left for already-cleaned nodeId must not throw');

    // State must still be clean
    assert.strictEqual(mgr.pipes.has('pod-double'), false);
    assert.strictEqual(mgr.pipedProducers.has('pp-d1'), false);
  });

  // ── 5. setClusterManager called after start() — listener still attached ───
  it('setClusterManager after start() attaches listener immediately', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    // NOTE: intentionally NOT calling setClusterManager before start
    mgr.start();
    mgr.stop(); // stop the scan/sweep timers — we only care about the listener

    mgr.setClusterManager(cm);

    seedPipe(mgr, 'pod-late-wire', 't-late');
    cm.emit('member:left', 'pod-late-wire');

    assert.strictEqual(mgr.pipes.has('pod-late-wire'), false,
      'listener wired after start must still fire teardown');
  });

  // ── 6. member:left for a node with no pipe is a no-op (no error) ──────────
  it('member:left for an unknown nodeId (no pipe, no producers) is a silent no-op', () => {
    const cm = makeClusterManager();
    const { mgr } = buildManager();
    mgr.setClusterManager(cm);

    assert.doesNotThrow(
      () => cm.emit('member:left', 'ghost-node'),
      'member:left for a nodeId we never knew about must not throw'
    );
    // Nothing in the maps should have been affected
    assert.strictEqual(mgr.pipes.size, 0);
    assert.strictEqual(mgr.pipedProducers.size, 0);
  });
});
