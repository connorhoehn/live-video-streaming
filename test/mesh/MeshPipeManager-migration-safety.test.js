/**
 * Migration-safety tests for the LVS SFU mesh-pipe N² fix rollout.
 *
 * Background:
 *   Today's MeshPipeManager.fanOutProducer() walks every peer in the cluster
 *   and fires a mesh.pipe.produce RPC at each one — O(producers × peers) RPCs
 *   per publish. The N² fix introduces:
 *
 *     - A RoomMembership store (Redis-backed). When a WHEP subscriber lands
 *       on pod P for room R, P marks itself as a viewer of R. fanOutProducer
 *       on the publisher's pod reads the viewer set and only fans out to
 *       pods that actually have a subscriber.
 *     - A feature flag MESH_FANOUT_FILTER_ENABLED (default 'false') so the
 *       fix can be soaked in production with a kill-switch.
 *
 * These tests prove that turning the flag ON/OFF does not break either
 * configuration. They cover the rollout edge cases: fresh cluster (empty
 * membership), Redis failure (defensive fall-open), stale viewer sets
 * (peer died), and mid-flight flag flips.
 *
 * Mocking pattern: follows B2 (test/mesh-pipe-idempotency.test.js,
 * test/meshpipe-idempotency.test.js) — mock coordination, transportManager,
 * peerMessaging, and roomMembership as plain objects. No mediasoup, no
 * network, no Redis.
 *
 * Run with: node --test test/mesh/MeshPipeManager-migration-safety.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const MeshPipeManager = require('../../src/mesh/MeshPipeManager');

// ── Mocks ────────────────────────────────────────────────────────────────

function makeMockPipeTransport() {
  return {
    consume: async ({ producerId }) => ({
      id: `consumer-of-${producerId}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'video',
      rtpParameters: { codecs: [] },
      producerPaused: false,
    }),
    closed: false,
    close: () => {},
    observer: { once: () => {} },
  };
}

function makeMockTransportManager() {
  const pipeTransports = new Map();
  return {
    pipeTransports,
    getPipeTransport: (tid) => pipeTransports.get(tid) || { transport: makeMockPipeTransport() },
    async createPipeTransport() {
      const tid = `pt-${Math.random().toString(36).slice(2, 8)}`;
      const transport = makeMockPipeTransport();
      pipeTransports.set(tid, { transport });
      return { id: tid, ip: '10.0.0.1', port: 40000, srtpParameters: null };
    },
    async connectPipeTransport() { return true; },
  };
}

function makeMockCoordination(memberIds) {
  return {
    isConnected: () => true,
    getMembers: async () => memberIds.map((id) => ({ id, host: '10.0.0.2', port: 3001 })),
    getMember: async (id) => memberIds.includes(id)
      ? { id, host: '10.0.0.2', port: 3001 } : null,
  };
}

function makeMockPeerMessaging({ produceImpl } = {}) {
  const calls = []; // { peerId, topic, payload }
  return {
    calls,
    requestPeer: async (peerId, topic, payload, _opts) => {
      calls.push({ peerId, topic, payload });
      if (topic === 'mesh.pipe.handshake') {
        return { ip: '10.0.0.2', port: 41001, srtpParameters: null };
      }
      if (topic === 'mesh.pipe.produce') {
        if (produceImpl) return produceImpl(peerId, payload);
        return { id: payload.id };
      }
      return null;
    },
    sendToPeer: async () => {},
  };
}

function makeMockProducer(id) {
  return { id: id || `prod-${Math.random().toString(36).slice(2, 8)}`, kind: 'video' };
}

/**
 * Build a MeshPipeManager pre-wired with mocks AND pre-populated pipes
 * to every remote — so fanOutProducer skips the handshake path entirely
 * and goes straight to the per-peer consume + _sendProduceRpc loop.
 * That's what we want to observe: which peers does fanOutProducer
 * actually emit produce RPCs to under each flag/membership condition?
 */
function makeMgrWithPipes({
  nodeId = 'sfu-A',
  remoteIds = ['sfu-B', 'sfu-C', 'sfu-D'],
  roomMembership = undefined,
  peerMessagingOpts = {},
} = {}) {
  const peerMessaging = makeMockPeerMessaging(peerMessagingOpts);
  const transportManager = makeMockTransportManager();
  const coordination = makeMockCoordination([nodeId, ...remoteIds]);

  const mgr = new MeshPipeManager({
    nodeId,
    router: { id: 'test-router' },
    transportManager,
    coordination,
    peerMessaging,
    roomMembership,  // A1's injected dependency (undefined for legacy path)
  });

  // Pre-populate pipes to every remote so fanOutProducer doesn't try to
  // handshake. Each pipe needs a real entry in pipeTransports so
  // getPipeTransport(localTransportId) resolves.
  for (const rid of remoteIds) {
    const tid = `pt-to-${rid}`;
    transportManager.pipeTransports.set(tid, { transport: makeMockPipeTransport() });
    mgr.pipes.set(rid, { localTransportId: tid, failures: 0 });
  }

  return { mgr, peerMessaging, transportManager, coordination, remoteIds };
}

function produceRpcTargets(peerMessaging) {
  return peerMessaging.calls
    .filter((c) => c.topic === 'mesh.pipe.produce')
    .map((c) => c.peerId);
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('MeshPipeManager — migration-safety: MESH_FANOUT_FILTER_ENABLED rollout', () => {
  const ORIGINAL_FLAG = process.env.MESH_FANOUT_FILTER_ENABLED;

  beforeEach(() => {
    delete process.env.MESH_FANOUT_FILTER_ENABLED;
  });

  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) {
      delete process.env.MESH_FANOUT_FILTER_ENABLED;
    } else {
      process.env.MESH_FANOUT_FILTER_ENABLED = ORIGINAL_FLAG;
    }
  });

  // ── Scenario 1: Flag OFF (default) — legacy fan-to-all ─────────────────
  //
  // The pre-fix behaviour. With MESH_FANOUT_FILTER_ENABLED unset (or
  // 'false'), fanOutProducer must pipe the producer to EVERY remote in
  // the cluster, regardless of whether roomMembership has any data. This
  // is what production runs today and what every soak/rollback must
  // preserve.
  it('flag OFF (default): fans out to every peer regardless of roomMembership', async () => {
    // Even when a populated roomMembership says "only sfu-B viewing",
    // the flag-off path must still fan to B, C, AND D.
    const roomMembership = {
      getViewerPodsForArn: async (_roomId) => new Set(['sfu-B']), // would filter to B only
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p1'),
      roomId: 'arn:room-1',
      participantId: 'alice',
    });

    const targets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(
      targets,
      ['sfu-B', 'sfu-C', 'sfu-D'],
      'flag-off path must fan to every peer (legacy behaviour)'
    );
  });

  it("flag explicitly 'false': fans out to every peer (kill-switch confirmed)", async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'false';
    const roomMembership = {
      getViewerPodsForArn: async () => new Set(['sfu-B']),
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer(),
      roomId: 'arn:room-2',
      participantId: 'alice',
    });

    const targets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(
      targets,
      ['sfu-B', 'sfu-C', 'sfu-D'],
      "flag='false' must fan to every peer (operator kill-switch)"
    );
  });

  // ── Scenario 2: Flag ON, RoomMembership populated — filter works ───────
  it('flag ON + RoomMembership populated: fans only to viewer pods', async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';
    const roomMembership = {
      getViewerPodsForArn: async (roomId) => {
        assert.strictEqual(roomId, 'arn:room-filtered',
          'filter must query membership for the producer’s roomId');
        return new Set(['sfu-B', 'sfu-D']); // sfu-C is NOT viewing
      },
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p-filtered'),
      roomId: 'arn:room-filtered',
      participantId: 'alice',
    });

    const targets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(
      targets,
      ['sfu-B', 'sfu-D'],
      'flag-on path with viewer set must fan ONLY to viewer pods'
    );
  });

  // ── Scenario 3: Flag ON, RoomMembership empty — safe NO-OP ─────────────
  //
  // Fresh cluster: no WHEP subscriber has marked any pod yet, so the
  // viewer set for this room is empty. The safe-rollout posture is to
  // fan out to NOBODY — empty set means literally nobody is watching, so
  // the producer's RTP would be discarded on every peer anyway.
  //
  // RESOLVED at A2-merge time per this report's caveat: empty viewer set
  // = fan-to-all (degraded mode). Fanning to none would strand the WHEP
  // subscriber permanently in the WHIP-before-WHEP race window (the WHEP
  // handler has no mechanism to re-trigger fan-out on cache miss). The
  // filter engages on the next producer event once any WHEP marks any
  // pod. See MeshPipeManager.js — search for "warmup race".
  it('flag ON + RoomMembership empty: falls back to fan-to-all (degraded, race-safe)', async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';
    const roomMembership = {
      getViewerPodsForArn: async () => new Set(), // nobody viewing yet
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p-nobody-watching'),
      roomId: 'arn:room-empty',
      participantId: 'alice',
    });

    const targets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(
      targets, ['sfu-B', 'sfu-C', 'sfu-D'],
      'empty viewer set MUST fall back to fan-to-all (race-safe degraded mode)'
    );
  });

  // ── Scenario 4: Mid-flight flag flip OFF → ON — existing pipes survive ─
  //
  // Operator flips the flag ON at runtime. Pipes built during the flag-OFF
  // period (i.e. to every peer) must NOT be torn down — only FUTURE
  // fan-outs are filtered. The fix is fan-out-side, not pipe-lifecycle-side.
  it('flag flip OFF → ON: existing pipes survive; future fan-outs filtered', async () => {
    // Phase 1: flag OFF, publish — should fan to every peer.
    const roomMembership = {
      getViewerPodsForArn: async () => new Set(['sfu-B']),
      markViewer: async () => {},
    };
    const { mgr, peerMessaging, remoteIds } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p-pre-flip'),
      roomId: 'arn:room-flip',
      participantId: 'alice',
    });

    const preFlipTargets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(preFlipTargets, ['sfu-B', 'sfu-C', 'sfu-D'],
      'pre-flip publish fans to every peer');

    // Existing pipes to every peer.
    for (const rid of remoteIds) {
      assert.ok(mgr.pipes.has(rid), `pipe to ${rid} exists before flip`);
    }

    // Phase 2: operator flips flag ON. Pipes are untouched.
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';

    for (const rid of remoteIds) {
      assert.ok(mgr.pipes.has(rid), `pipe to ${rid} STILL exists after flip`);
    }

    // Phase 3: next publish — should filter to viewers only.
    peerMessaging.calls.length = 0;
    await mgr.fanOutProducer({
      producer: makeMockProducer('p-post-flip'),
      roomId: 'arn:room-flip',
      participantId: 'alice',
    });

    const postFlipTargets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(postFlipTargets, ['sfu-B'],
      'post-flip publish must filter to viewer pods only');
  });

  // ── Scenario 5: Mid-flight flag flip ON → OFF — revert to fan-to-all ───
  it('flag flip ON → OFF: future fan-outs revert to fan-to-all', async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';
    const roomMembership = {
      getViewerPodsForArn: async () => new Set(['sfu-B']),
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    // Phase 1: flag ON, filtered.
    await mgr.fanOutProducer({
      producer: makeMockProducer('p-flag-on'),
      roomId: 'arn:room-revert',
      participantId: 'alice',
    });
    assert.deepStrictEqual(produceRpcTargets(peerMessaging).sort(), ['sfu-B'],
      'flag-on publish filters to viewers');

    // Phase 2: operator pulls the kill-switch.
    process.env.MESH_FANOUT_FILTER_ENABLED = 'false';
    peerMessaging.calls.length = 0;

    // Phase 3: next publish goes everywhere again. No state cleanup required.
    await mgr.fanOutProducer({
      producer: makeMockProducer('p-flag-off'),
      roomId: 'arn:room-revert',
      participantId: 'alice',
    });
    assert.deepStrictEqual(produceRpcTargets(peerMessaging).sort(),
      ['sfu-B', 'sfu-C', 'sfu-D'],
      'flag-off publish reverts to fan-to-all');
  });

  // ── Scenario 6: RoomMembership Redis failure — fall open ───────────────
  //
  // If the roomMembership backing store throws (Redis down, network blip,
  // serialization error), the safe behaviour is to fall OPEN and fan to
  // every peer — i.e. degrade to the pre-fix behaviour. The unsafe
  // behaviour would be to fan to none (which would silently black-screen
  // every viewer cluster-wide on a single Redis stutter).
  it('flag ON + RoomMembership throws: falls open (fan-to-all, not fan-to-none)', async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';
    const roomMembership = {
      getViewerPodsForArn: async () => { throw new Error('redis: connection refused'); },
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({ roomMembership });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p-redis-down'),
      roomId: 'arn:room-redis-down',
      participantId: 'alice',
    });

    const targets = produceRpcTargets(peerMessaging).sort();
    assert.deepStrictEqual(
      targets, ['sfu-B', 'sfu-C', 'sfu-D'],
      'roomMembership failure MUST fall open to fan-to-all, not fan-to-none'
    );
  });

  // ── Scenario 7: Stale viewer set — dead-peer attempt is isolated ───────
  //
  // RoomMembership reports a pod that has since died. fanOutProducer
  // attempts _sendProduceRpc against that pod, the RPC fails, and the
  // existing MAX_PIPE_FAILURES / evictPipe logic handles it. The
  // critical guarantee is that the dead-pod failure does NOT cascade
  // into the loop and skip subsequent live peers.
  it('flag ON + stale viewer (dead peer): dead-peer failure is isolated; live peers still receive', async () => {
    process.env.MESH_FANOUT_FILTER_ENABLED = 'true';
    // Membership reports B (alive) and D (alive) — but C is in the set
    // too as a stale entry. C's pipe still exists in mgr.pipes (it died
    // mid-loop and the scan hasn't evicted yet).
    const roomMembership = {
      getViewerPodsForArn: async () => new Set(['sfu-B', 'sfu-C', 'sfu-D']),
      markViewer: async () => {},
    };
    const { mgr, peerMessaging } = makeMgrWithPipes({
      roomMembership,
      peerMessagingOpts: {
        produceImpl: (peerId) => {
          if (peerId === 'sfu-C') {
            // Simulate the dead-peer RPC failure path. Returning
            // {error: ...} matches _sendProduceRpc's failure shape.
            return { error: `No pipe from sfu-A` }; // peerEvicted message
          }
          return { id: 'ok' };
        },
      },
    });

    await mgr.fanOutProducer({
      producer: makeMockProducer('p-stale'),
      roomId: 'arn:room-stale',
      participantId: 'alice',
    });

    // All three peers were ATTEMPTED — that's the isolation guarantee.
    // The stale peer's failure didn't short-circuit the loop.
    const attempted = produceRpcTargets(peerMessaging);
    assert.ok(attempted.includes('sfu-B'), 'live peer B was attempted');
    assert.ok(attempted.includes('sfu-D'), 'live peer D was attempted');
    assert.ok(attempted.includes('sfu-C'), 'stale peer C was attempted');

    // The recovery branch on the stale peer may have issued additional
    // RPCs (re-handshake + retry) but those don't matter for this test
    // — the guarantee is that B and D still got served.
    const liveTargets = attempted.filter((p) => p === 'sfu-B' || p === 'sfu-D');
    assert.strictEqual(liveTargets.length >= 2, true,
      'stale-peer failure must NOT cascade-fail live peers');
  });
});
