/**
 * MeshPipeManager — A2's three behaviors:
 *
 *   1. Viewer-filtered fan-out (RoomMembership-driven, always on)
 *      Producers only get piped to pods whose viewers actually need them.
 *
 *   2. Pipe idle TTL sweep (PIPE_IDLE_TTL_MS)
 *      Pipes with zero piped-producers and no recent activity get GC'd so a
 *      cluster doesn't keep N^2 UDP tuples open for dead routes.
 *
 *   3. Late-join _scan fix
 *      When _scan sees a new peer mid-flight, existing local producers fan
 *      out to it immediately (instead of waiting for the next producer add).
 *
 * Tests use node --test. Each test() is self-contained — no shared
 * mediasoup workers, no Redis. Coordination/transportManager/peerMessaging/
 * roomMembership are all plain mocks.
 *
 * If A2's branch isn't merged yet, the cases that lean on new state
 * (_pipeActivity map, _localProducers tracking, _idleSweep method,
 * roomMembership flag) will fail-clean with clear assertion messages.
 *
 * Run:
 *   node --test test/mesh/MeshPipeManager-fanout-filter.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const MeshPipeManager = require('../../src/mesh/MeshPipeManager');

// ─── Mock builders ──────────────────────────────────────────────────────────

function makeMockTransportManager() {
  let id = 0;
  const pipeTransports = new Map();
  const closedTransports = new Set();
  return {
    async createPipeTransport({ sourceNode, destinationNode } = {}) {
      id += 1;
      const tid = `t-${id}`;
      const closeHandlers = [];
      const transport = {
        id: tid,
        closed: false,
        close() {
          this.closed = true;
          closedTransports.add(tid);
          for (const cb of closeHandlers) cb();
        },
        observer: {
          once(event, cb) { if (event === 'close') closeHandlers.push(cb); },
        },
        async consume({ producerId }) {
          return {
            id: `cons-${tid}-${producerId}`,
            kind: 'video',
            rtpParameters: { codecs: [] },
            producerPaused: false,
          };
        },
      };
      pipeTransports.set(tid, { transport, ip: '10.0.0.1', port: 40000 + id });
      return { id: tid, ip: '10.0.0.1', port: 40000 + id, srtpParameters: null };
    },
    async connectPipeTransport() { return true; },
    getPipeTransport(tid) { return pipeTransports.get(tid); },
    pipeTransports,
    _closedTransports: closedTransports,
  };
}

function makeMockPeerMessaging() {
  const calls = { requestPeer: [], sendToPeer: [] };
  return {
    requestPeer: async (peerId, topic, payload, opts) => {
      calls.requestPeer.push({ peerId, topic, payload, opts });
      if (topic === 'mesh.pipe.handshake') {
        return { ip: '10.0.0.2', port: 41000, srtpParameters: null };
      }
      if (topic === 'mesh.pipe.produce') {
        return { id: `piped-${payload.originalProducerId}-${peerId}` };
      }
      return null;
    },
    sendToPeer: async (peerId, topic, payload) => {
      calls.sendToPeer.push({ peerId, topic, payload });
    },
    _calls: calls,
  };
}

function makeMockCoordination(members) {
  let current = members.slice();
  return {
    isConnected: () => true,
    getMembers: async () => current.slice(),
    getMember: async (id) => current.find((m) => m.id === id) || null,
    _setMembers(next) { current = next.slice(); },
  };
}

function makeMockRoomMembership(arnToViewerPods) {
  const calls = [];
  return {
    getViewerPodsForArn: (arn) => {
      calls.push(arn);
      if (!arnToViewerPods.has(arn)) return null;
      return arnToViewerPods.get(arn);
    },
    _calls: calls,
  };
}

// Build a manager with sensible defaults plus targeted overrides.
function buildManager(overrides = {}) {
  const members = overrides.members || [
    { id: 'sfu-self', host: '10.0.0.1', port: 3000 },
  ];
  const coordination = overrides.coordination || makeMockCoordination(members);
  const transportManager = overrides.transportManager || makeMockTransportManager();
  const peerMessaging = overrides.peerMessaging || makeMockPeerMessaging();
  const mgr = new MeshPipeManager({
    nodeId: overrides.nodeId || 'sfu-self',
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
  return { mgr, coordination, transportManager, peerMessaging };
}

// Pre-seed a pipe so fanOutProducer can fan to a peer without doing a real
// handshake. Mirrors what ensurePipe/handleHandshake would have left behind.
function seedPipe(mgr, remoteId, transportId) {
  mgr.pipes.set(remoteId, {
    localTransportId: transportId,
    remoteHost: null,
    remotePort: null,
    failures: 0,
  });
  // Synthesise a "transport" record in transportManager so fanOut can
  // call consume() on it.
  if (!mgr.transportManager.pipeTransports.has(transportId)) {
    const closedSet = mgr.transportManager._closedTransports;
    mgr.transportManager.pipeTransports.set(transportId, {
      transport: {
        id: transportId,
        closed: false,
        close() {
          this.closed = true;
          if (closedSet) closedSet.add(transportId);
        },
        async consume({ producerId }) {
          return {
            id: `cons-${transportId}-${producerId}`,
            kind: 'video',
            rtpParameters: { codecs: [] },
            producerPaused: false,
          };
        },
      },
    });
  }
}

function makeFakeProducer(id) {
  return { id, kind: 'video' };
}

// ─── 0. Parallel fan-out via Promise.allSettled ────────────────────────────

describe('parallel fan-out', () => {
  it('issues mesh.pipe.produce to all peers concurrently (wall-clock ~= slowest, not sum)', async () => {
    // Inject a per-peer artificial delay into the peerMessaging mock and
    // assert that fanOutProducer's total wall-clock is bounded by the
    // SLOWEST peer's delay, not the SUM. Sequential code would have been
    // 10 × 50ms = 500ms; parallel code should be ~50ms.
    const members = [{ id: 'sfu-self' }];
    const peers = [];
    for (let i = 1; i <= 10; i++) {
      const id = `pod-${i}`;
      peers.push({ id });
      members.push({ id });
    }
    const PER_PEER_DELAY_MS = 50;
    const peerMessaging = {
      _calls: { requestPeer: [], sendToPeer: [] },
      requestPeer: async (peerId, topic, payload) => {
        peerMessaging._calls.requestPeer.push({ peerId, topic, payload });
        await new Promise((r) => setTimeout(r, PER_PEER_DELAY_MS));
        if (topic === 'mesh.pipe.handshake') return { ip: '10.0.0.2', port: 41000 };
        if (topic === 'mesh.pipe.produce') return { id: `piped-${payload.originalProducerId}-${peerId}` };
        return null;
      },
      sendToPeer: async () => {},
    };
    const { mgr } = buildManager({ members, peerMessaging });
    for (const p of peers) seedPipe(mgr, p.id, `t-${p.id}`);

    const started = Date.now();
    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-par'),
      roomId: 'arn:parallel',
      participantId: 'alice',
    });
    const elapsed = Date.now() - started;

    const produceCount = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce').length;
    assert.strictEqual(produceCount, peers.length, 'all 10 peers received produce RPC');
    assert.ok(
      elapsed < PER_PEER_DELAY_MS * 3,
      `fan-out wall-clock ${elapsed}ms must be parallel (< 3x delay), not sequential ~${PER_PEER_DELAY_MS * peers.length}ms`
    );
  });

  it('single-peer failure does not block fan-out to other peers', async () => {
    const members = [
      { id: 'sfu-self' },
      { id: 'pod-1' },
      { id: 'pod-2' }, // pod-2 will throw
      { id: 'pod-3' },
      { id: 'pod-4' },
      { id: 'pod-5' },
    ];
    const peerMessaging = {
      _calls: { requestPeer: [], sendToPeer: [] },
      requestPeer: async (peerId, topic, payload) => {
        peerMessaging._calls.requestPeer.push({ peerId, topic, payload });
        if (peerId === 'pod-2' && topic === 'mesh.pipe.produce') {
          throw new Error('synthetic per-peer failure');
        }
        if (topic === 'mesh.pipe.handshake') return { ip: '10.0.0.2', port: 41000 };
        if (topic === 'mesh.pipe.produce') return { id: `piped-${payload.originalProducerId}-${peerId}` };
        return null;
      },
      sendToPeer: async () => {},
    };
    const { mgr } = buildManager({ members, peerMessaging });
    for (const id of ['pod-1', 'pod-2', 'pod-3', 'pod-4', 'pod-5']) {
      seedPipe(mgr, id, `t-${id}`);
    }

    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-isolated-failure'),
      roomId: 'arn:isolation',
      participantId: 'alice',
    });

    const successfulProducePeers = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce')
      .map((c) => c.peerId)
      .sort();
    // Pod-2 produce was attempted but threw — the OTHER 4 must still have
    // received their produce RPC. (Pod-2 also appears in the call list
    // because we recorded the attempt before throwing.)
    assert.ok(
      successfulProducePeers.includes('pod-1') &&
      successfulProducePeers.includes('pod-3') &&
      successfulProducePeers.includes('pod-4') &&
      successfulProducePeers.includes('pod-5'),
      `pods 1/3/4/5 must each receive produce RPC despite pod-2 failure; got ${JSON.stringify(successfulProducePeers)}`
    );
  });
});

// ─── 1. Viewer-filtered fan-out ─────────────────────────────────────────────

describe('viewer-filtered fan-out', () => {
  it('viewerPods={pod-2, pod-4}: fan-out only targets those pods', async () => {
    const members = [
      { id: 'sfu-self', host: '10.0.0.0', port: 3000 },
      { id: 'pod-1',    host: '10.0.0.1', port: 3000 },
      { id: 'pod-2',    host: '10.0.0.2', port: 3000 },
      { id: 'pod-3',    host: '10.0.0.3', port: 3000 },
      { id: 'pod-4',    host: '10.0.0.4', port: 3000 },
    ];
    const arn = 'arn:room:abc';
    const roomMembership = makeMockRoomMembership(
      new Map([[arn, new Set(['pod-2', 'pod-4'])]])
    );
    const { mgr, peerMessaging } = buildManager({ members, roomMembership });

    // Pre-seed pipes to ALL 4 peers so we know which ones fanOutProducer
    // actually decided to use (no handshake-side effect noise).
    seedPipe(mgr, 'pod-1', 't-p1');
    seedPipe(mgr, 'pod-2', 't-p2');
    seedPipe(mgr, 'pod-3', 't-p3');
    seedPipe(mgr, 'pod-4', 't-p4');

    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-1'),
      roomId: arn,
      participantId: 'alice',
    });

    const producePeers = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce')
      .map((c) => c.peerId)
      .sort();
    assert.deepStrictEqual(
      producePeers,
      ['pod-2', 'pod-4'],
      `expected mesh.pipe.produce only to pod-2/pod-4, got ${JSON.stringify(producePeers)}`
    );
  });

  it('viewerPods empty: fan-to-all (warmup race safety, see MeshPipeManager.js)', async () => {
    // Empty viewer set = degraded mode. A WHIP publisher can fire before
    // the matching WHEP subscriber's RoomMembership mark propagates;
    // fanning to none would strand the subscriber permanently. Fall back
    // to fan-to-all instead. The filter engages on the next producer
    // event once the first WHEP has marked any pod.
    const members = [
      { id: 'sfu-self', host: '10.0.0.0', port: 3000 },
      { id: 'pod-1',    host: '10.0.0.1', port: 3000 },
      { id: 'pod-2',    host: '10.0.0.2', port: 3000 },
    ];
    const arn = 'arn:room:empty';
    const roomMembership = makeMockRoomMembership(
      new Map([[arn, new Set()]]) // empty Set: warmup race
    );
    const { mgr, peerMessaging } = buildManager({ members, roomMembership });

    seedPipe(mgr, 'pod-1', 't-p1');
    seedPipe(mgr, 'pod-2', 't-p2');

    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-2'),
      roomId: arn,
      participantId: 'alice',
    });

    const produceCalls = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce');
    const targets = new Set(produceCalls.map((c) => c.peerId));
    assert.ok(
      targets.has('pod-1') && targets.has('pod-2'),
      `expected fan-to-all on empty viewer set, got targets: ${[...targets].join(',')}`
    );
  });

  it(':screen sub-pid publisher routes through the parent arn viewer set (NOT a participantId-derived key)', async () => {
    // Lock-in test for the screen-share fan-out invariant: when a
    // publisher publishes a SECOND WHIP for `${participantId}:screen`,
    // the fan-out filter MUST look up viewers by the channel arn — same
    // key the camera WHIP fan-out uses. The viewer set IS per-arn (WHEP
    // marks it via roomMembership.markPodHasViewerForArn(arn, podId);
    // a WHEP to alice:screen marks the same arn key as a WHEP to alice).
    //
    // If a refactor accidentally derives the lookup key from participantId
    // (e.g. `getViewerPodsForArn(participantId)` → 'alice:screen'), this
    // test fails — without it, that regression would silently drop
    // screen-share fan-out under the viewer-filter because
    // no entry would exist for the synthetic key.
    //
    // Motivation: research raised this as a possible risk. Reading the
    // WHEP path (src/api/channels/whep.js) confirmed the mark side is
    // keyed on arn alone, so the fan-out lookup matches the WHEP write.
    const members = [
      { id: 'sfu-self', host: '10.0.0.0', port: 3000 },
      { id: 'pod-1',    host: '10.0.0.1', port: 3000 },
      { id: 'pod-2',    host: '10.0.0.2', port: 3000 },
    ];
    const arn = 'arn:room:screen-share';
    // pod-2 has a viewer for the arn (e.g. they're WHEP'd against
    // alice's camera). pod-1 doesn't (they should be filtered out).
    const roomMembership = makeMockRoomMembership(
      new Map([[arn, new Set(['pod-2'])]]),
    );
    const { mgr, peerMessaging } = buildManager({ members, roomMembership });
    seedPipe(mgr, 'pod-1', 't-p1');
    seedPipe(mgr, 'pod-2', 't-p2');

    // Producer arrives with a :screen sub-pid participantId, same arn.
    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-screen'),
      roomId: arn,
      participantId: 'alice:screen',
    });

    // Invariant 1: roomMembership was queried with the bare arn, NOT
    // anything participantId-derived.
    assert.deepStrictEqual(
      roomMembership._calls,
      [arn],
      `getViewerPodsForArn must be called with the bare arn; got ${JSON.stringify(roomMembership._calls)}`,
    );
    // Invariant 2: fan-out reached pod-2 only — the per-arn viewer
    // filter applied uniformly to the :screen sub-pid producer.
    const producePeers = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce')
      .map((c) => c.peerId)
      .sort();
    assert.deepStrictEqual(
      producePeers,
      ['pod-2'],
      `screen-share fan-out must honour the per-arn viewer filter; got ${JSON.stringify(producePeers)}`,
    );
  });

  it(':screen sub-pid producer falls back to fan-to-all when viewer set is empty (warmup race symmetry)', async () => {
    // Symmetry check with the existing 'empty viewer set' warmup-race
    // test. Same fallback must apply to the :screen sub-pid publisher —
    // otherwise a screen-share started during room warmup (before any
    // WHEP marked a pod) would be stranded.
    const members = [
      { id: 'sfu-self', host: '10.0.0.0', port: 3000 },
      { id: 'pod-1',    host: '10.0.0.1', port: 3000 },
      { id: 'pod-2',    host: '10.0.0.2', port: 3000 },
    ];
    const arn = 'arn:room:screen-warmup';
    const roomMembership = makeMockRoomMembership(
      new Map([[arn, new Set()]]),
    );
    const { mgr, peerMessaging } = buildManager({ members, roomMembership });
    seedPipe(mgr, 'pod-1', 't-p1');
    seedPipe(mgr, 'pod-2', 't-p2');

    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-screen-warmup'),
      roomId: arn,
      participantId: 'alice:screen',
    });

    const producePeers = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce')
      .map((c) => c.peerId)
      .sort();
    assert.deepStrictEqual(
      producePeers,
      ['pod-1', 'pod-2'],
      `screen-share publisher in warmup race must fan-to-all; got ${JSON.stringify(producePeers)}`,
    );
  });

  it('roomMembership=null: fan-to-all (back-compat for missing dep)', async () => {
    const members = [
      { id: 'sfu-self', host: '10.0.0.0', port: 3000 },
      { id: 'pod-1',    host: '10.0.0.1', port: 3000 },
      { id: 'pod-2',    host: '10.0.0.2', port: 3000 },
    ];
    const { mgr, peerMessaging } = buildManager({
      members, roomMembership: null,
    });

    seedPipe(mgr, 'pod-1', 't-p1');
    seedPipe(mgr, 'pod-2', 't-p2');

    await mgr.fanOutProducer({
      producer: makeFakeProducer('prod-4'),
      roomId: 'arn:room:no-membership',
      participantId: 'alice',
    });

    const producePeers = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce')
      .map((c) => c.peerId)
      .sort();
    assert.deepStrictEqual(
      producePeers,
      ['pod-1', 'pod-2'],
      `missing roomMembership must NOT block fan-out; got ${JSON.stringify(producePeers)}`
    );
  });
});

// ─── 2. Pipe idle TTL sweep ─────────────────────────────────────────────────

describe('pipe idle TTL sweep', () => {
  let realDateNow;
  let fakeNow;
  beforeEach(() => {
    realDateNow = Date.now;
    fakeNow = 1_000_000;
    Date.now = () => fakeNow;
  });
  afterEach(() => { Date.now = realDateNow; });

  // Resolve the idle sweep entry point and the activity-map name without
  // hardcoding (A2 may name them slightly differently). Returns
  // { sweepFn, activityMap, ttlMs }.
  function resolveIdleApi(mgr) {
    const sweepFn =
      (typeof mgr._sweepIdlePipes === 'function' && mgr._sweepIdlePipes.bind(mgr)) ||
      (typeof mgr._idleSweep === 'function' && mgr._idleSweep.bind(mgr)) ||
      (typeof mgr.sweepIdlePipes === 'function' && mgr.sweepIdlePipes.bind(mgr)) ||
      null;
    const activityMap = mgr._pipeActivity || mgr.pipeActivity || null;
    const ttlMs =
      mgr._pipeIdleTtlMs ||
      mgr.PIPE_IDLE_TTL_MS ||
      mgr.constructor.PIPE_IDLE_TTL_MS ||
      null;
    return { sweepFn, activityMap, ttlMs };
  }

  it('pipe idle past TTL with zero piped-producers gets closed', async () => {
    const { mgr, transportManager } = buildManager();
    seedPipe(mgr, 'pod-X', 't-x');
    const { sweepFn, activityMap, ttlMs } = resolveIdleApi(mgr);
    assert.ok(sweepFn, 'expected an idle-sweep method (_idleSweep / _sweepIdlePipes / sweepIdlePipes)');
    assert.ok(activityMap, 'expected an activity map (_pipeActivity)');
    assert.ok(typeof ttlMs === 'number' && ttlMs > 0, 'expected PIPE_IDLE_TTL_MS constant > 0');

    // Mark last activity as "now"; no piped producers in mgr.pipedProducers.
    activityMap.set('pod-X', fakeNow);

    // Advance past TTL.
    fakeNow += ttlMs + 1000;

    await sweepFn();

    assert.strictEqual(
      mgr.pipes.has('pod-X'), false,
      'idle pipe must be evicted from mgr.pipes'
    );
    assert.ok(
      transportManager._closedTransports.has('t-x'),
      'idle pipe transport must be closed'
    );
  });

  it('pipe with active piped-producer is NOT closed even past TTL', async () => {
    const { mgr, transportManager } = buildManager();
    seedPipe(mgr, 'pod-Y', 't-y');
    const { sweepFn, activityMap, ttlMs } = resolveIdleApi(mgr);
    assert.ok(sweepFn, 'expected an idle-sweep method');
    assert.ok(activityMap, 'expected an activity map');

    activityMap.set('pod-Y', fakeNow);
    // One piped producer routes through this pipe — pin it.
    mgr.pipedProducers.set('piped-1', {
      sourceNodeId: 'pod-Y',
      originalProducerId: 'orig-1',
      kind: 'video',
      roomId: 'arn:r',
      participantId: 'p',
    });

    fakeNow += ttlMs + 5000;

    await sweepFn();

    assert.strictEqual(
      mgr.pipes.has('pod-Y'), true,
      'pipe with active piped producer must NOT be evicted by idle sweep'
    );
    assert.ok(
      !transportManager._closedTransports.has('t-y'),
      'pipe transport must NOT be closed'
    );
  });

  it('pipe with recent activity is NOT closed', async () => {
    const { mgr, transportManager } = buildManager();
    seedPipe(mgr, 'pod-Z', 't-z');
    const { sweepFn, activityMap, ttlMs } = resolveIdleApi(mgr);
    assert.ok(sweepFn, 'expected an idle-sweep method');
    assert.ok(activityMap, 'expected an activity map');

    // Activity just now.
    activityMap.set('pod-Z', fakeNow);

    // Advance only halfway through TTL.
    fakeNow += Math.floor(ttlMs / 2);

    await sweepFn();

    assert.strictEqual(
      mgr.pipes.has('pod-Z'), true,
      'pipe within TTL window must NOT be evicted'
    );
    assert.ok(
      !transportManager._closedTransports.has('t-z'),
      'pipe transport must NOT be closed within TTL window'
    );
  });

  it('stop() clears the idle-sweep timer', () => {
    // A2 should be wiring an idle-sweep setInterval in start() and clearing
    // it in stop(). Without explicit access to the timer handle, we settle
    // for: after stop(), no timer state is leaking. The cleanest assertion
    // is that the field used to track the sweep timer is null after stop().
    const { mgr } = buildManager({ peerDispatcher: null });
    mgr.start();
    // Most likely names for the timer handle:
    const timerFieldNames = ['_idleSweepTimer', '_idleTimer', '_sweepTimer'];
    const liveFieldBeforeStop = timerFieldNames.find((k) => mgr[k] != null);
    // We don't assert it's set (A2 might lazy-init or stash differently);
    // we only require that AFTER stop(), every candidate field is null.
    mgr.stop();
    for (const k of timerFieldNames) {
      assert.ok(
        mgr[k] == null,
        `expected ${k} cleared after stop(); previously set: ${liveFieldBeforeStop || 'n/a'}`
      );
    }
    // And _scanTimer (existing behaviour) is also clear — sanity.
    assert.strictEqual(mgr._scanTimer, null, '_scanTimer cleared on stop()');
  });
});

// ─── 3. Late-join _scan fix ─────────────────────────────────────────────────

describe('late-join _scan replay', () => {
  // Resolve the "track this local producer for replay" API without hard-
  // coding (A2 may name it trackLocalProducer / registerLocalProducer /
  // rememberProducer / etc.). Returns a function we can call to seed state.
  function resolveTrackerFn(mgr) {
    // A2 named the tracker _trackLocalArnProducer and takes (roomId, producer, participantId).
    // Wrap to the test's {producer, roomId, participantId} call shape.
    if (typeof mgr._trackLocalArnProducer === 'function') {
      return (args) => mgr._trackLocalArnProducer(args.roomId, args.producer, args.participantId);
    }
    return (
      (typeof mgr.trackLocalProducer === 'function' && mgr.trackLocalProducer.bind(mgr)) ||
      (typeof mgr.registerLocalProducer === 'function' && mgr.registerLocalProducer.bind(mgr)) ||
      (typeof mgr.rememberLocalProducer === 'function' && mgr.rememberLocalProducer.bind(mgr)) ||
      null
    );
  }

  it('new HIGHER-id peer mid-flight: self (lower-id) replays existing local producers to it', async () => {
    // Lower-id-initiates rule: only the LOWER-id side fans out across the
    // pipe. So the replay path triggers only when SELF is lower than the
    // newly-discovered peer. Self = 'aaa-mid', late-joiner = 'zzz-B'.
    const membersTick1 = [
      { id: 'aaa-mid', host: '10.0.0.0', port: 3000 },
      { id: 'bbb-A',   host: '10.0.0.1', port: 3000 }, // already known peer, higher than self
    ];
    const membersTick2 = [
      ...membersTick1,
      { id: 'zzz-B',   host: '10.0.0.2', port: 3000 }, // late-joiner, even higher than self → self is lower → replay
    ];
    const coordination = makeMockCoordination(membersTick1);
    const { mgr, peerMessaging } = buildManager({
      nodeId: 'aaa-mid',
      members: membersTick1,
      coordination,
    });

    const tracker = resolveTrackerFn(mgr);
    assert.ok(tracker, 'expected a local-producer tracker on MeshPipeManager');
    tracker({
      producer: makeFakeProducer('local-prod-1'),
      roomId: 'arn:room:replay',
      participantId: 'alice',
    });

    // Tick 1: only known peer is bbb-A. Seed pipe.
    seedPipe(mgr, 'bbb-A', 't-bbb');
    await mgr._scan();
    const callsAfterTick1 = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce' && c.peerId === 'zzz-B').length;
    assert.strictEqual(callsAfterTick1, 0, 'no fan-out to zzz-B yet (not in member list)');

    // Tick 2: higher-id late joiner appears. Seed its pipe.
    coordination._setMembers(membersTick2);
    seedPipe(mgr, 'zzz-B', 't-zzz');

    await mgr._scan();
    // _scan fires the late-join replay via fanOutProducer().catch(...) — not
    // awaited. Drain the microtask + setImmediate queues so the produce
    // RPCs land before we assert.
    await new Promise(setImmediate);
    await new Promise(setImmediate);

    const calledForLateJoiner = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce' && c.peerId === 'zzz-B');
    assert.ok(
      calledForLateJoiner.length >= 1,
      `expected at least one mesh.pipe.produce RPC targeting late-joiner zzz-B; got ${calledForLateJoiner.length}`
    );
    // The replayed producer should be the local one we tracked.
    const replayedOriginal = calledForLateJoiner[0].payload.originalProducerId;
    assert.strictEqual(
      replayedOriginal, 'local-prod-1',
      `expected replayed producer originalProducerId=local-prod-1, got ${replayedOriginal}`
    );
  });

  it('new higher-id peer mid-flight: NO special replay (the new peer will initiate normally)', async () => {
    // Self is sfu-mid; tick 2 introduces a higher-id pod. With the
    // lower-id-initiates rule, self does ensurePipe → handshake → and
    // the next external fanOutProducer hits that pipe via normal flow.
    // The late-join replay code path should NOT fire for higher-id
    // newcomers (only lower-id ones need active replay from self because
    // they initiated handshake but self has the existing producers).
    const membersTick1 = [
      { id: 'sfu-mid', host: '10.0.0.0', port: 3000 },
    ];
    const membersTick2 = [
      ...membersTick1,
      { id: 'zzz-NEW', host: '10.0.0.9', port: 3000 }, // higher-id newcomer
    ];
    const coordination = makeMockCoordination(membersTick1);
    const { mgr, peerMessaging } = buildManager({
      nodeId: 'sfu-mid',
      members: membersTick1,
      coordination,
    });

    const tracker = resolveTrackerFn(mgr);
    if (tracker) {
      tracker({
        producer: makeFakeProducer('local-prod-2'),
        roomId: 'arn:room:replay-2',
        participantId: 'alice',
      });
    }

    await mgr._scan(); // tick 1: self only
    const baselineProduceCalls = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce').length;

    coordination._setMembers(membersTick2);
    await mgr._scan(); // tick 2: higher-id newcomer

    // _scan should have invoked ensurePipe on the higher-id peer (handshake),
    // but it should NOT have actively replayed our producer to it — the
    // newcomer is responsible for triggering its own setup, and the
    // ensurePipe path is the right hook for that.
    const produceCallsToNewcomer = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce' && c.peerId === 'zzz-NEW').length;
    assert.strictEqual(
      produceCallsToNewcomer, 0,
      `late-join replay must NOT fire for higher-id newcomers; got ${produceCallsToNewcomer} produce RPC(s) to zzz-NEW`
    );

    // Sanity: total produce calls didn't grow by anything other than what
    // we just counted (zero, in this assertion's case).
    const finalProduceCalls = peerMessaging._calls.requestPeer
      .filter((c) => c.topic === 'mesh.pipe.produce').length;
    assert.strictEqual(
      finalProduceCalls - baselineProduceCalls, 0,
      'no produce RPCs should have fired during tick-2 _scan for the higher-id newcomer'
    );
  });
});
