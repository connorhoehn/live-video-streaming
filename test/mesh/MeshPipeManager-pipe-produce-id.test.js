/**
 * MeshPipeManager — F7 pipe-produce ID convention (audit F7, 2026-06-13).
 *
 * Verifies that _fanOutToOne prescribes `producer.id` (the source node's
 * ORIGINAL producer id) as the `id` field in the mesh.pipe.produce RPC
 * payload — NOT the pipe consumer's UUID.
 *
 * Mediasoup contract (Router.js:620):
 *   id: keepId ? producer.id : utils.generateUUIDv4()
 *
 * Using producer.id makes the idempotency guard in handleRemoteProduce key
 * on the canonical stream identity. Two concurrent fan-outs of the same
 * producer carry the same id, so only one produce() call reaches mediasoup.
 *
 * Run:
 *   node --test test/mesh/MeshPipeManager-pipe-produce-id.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const MeshPipeManager = require('../../src/mesh/MeshPipeManager');

// ─── Mock helpers ────────────────────────────────────────────────────────────

function makeMockTransportManager({ consumerIdSuffix = '-c' } = {}) {
  const pipeTransports = new Map();
  const produceCallIds = [];

  const transport = {
    id: 'pipe-t-1',
    closed: false,
    close() { this.closed = true; },
    observer: { once() {} },
    // consume() returns a fake consumer whose id is deliberately DIFFERENT
    // from the producer id — this is what mediasoup really does.
    async consume({ producerId }) {
      return {
        id: `${producerId}${consumerIdSuffix}`,  // e.g. "prod-abc-c"
        kind: 'video',
        rtpParameters: { codecs: [] },
        producerPaused: false,
      };
    },
  };

  pipeTransports.set('pipe-t-1', { transport, ip: '10.0.0.1', port: 40001 });

  return {
    getPipeTransport(tid) { return pipeTransports.get(tid); },
    pipeTransports,
    _transport: transport,
    _produceCallIds: produceCallIds,
  };
}

function makeMockPeerMessaging({ onProduce } = {}) {
  const produceCalls = [];
  return {
    async requestPeer(_peerId, topic, payload) {
      if (topic === 'mesh.pipe.produce') {
        produceCalls.push(payload);
        if (onProduce) return onProduce(payload);
        return { id: payload.id };
      }
      if (topic === 'mesh.pipe.handshake') {
        return { ip: '10.0.0.2', port: 41001, srtpParameters: null };
      }
      return null;
    },
    async sendToPeer() {},
    _produceCalls: produceCalls,
  };
}

function buildMgr({ peerMessaging } = {}) {
  const tm = makeMockTransportManager();
  const pm = peerMessaging || makeMockPeerMessaging();

  const mgr = new MeshPipeManager({
    nodeId: 'sfu-A',
    router: { id: 'router-1' },
    transportManager: tm,
    redisMesh: null,
    coordination: {
      isConnected: () => true,
      getMembers: async () => [
        { id: 'sfu-A', host: '10.0.0.1', port: 3000 },
        { id: 'sfu-B', host: '10.0.0.2', port: 3000 },
      ],
      getMember: async (id) => ({ id, host: '10.0.0.2', port: 3000 }),
    },
    listenIp: '10.0.0.1',
    announcedIp: '10.0.0.1',
    peerMessaging: pm,
    peerDispatcher: null,
    roomMembership: null,
  });

  // Pre-seed a pipe to sfu-B so _fanOutToOne can fan without doing a handshake.
  mgr.pipes.set('sfu-B', {
    localTransportId: 'pipe-t-1',
    remoteHost: '10.0.0.2',
    remotePort: 41001,
    failures: 0,
  });
  mgr._pipeActivity.set('sfu-B', Date.now());

  return { mgr, tm, pm };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('MeshPipeManager — pipe-produce ID convention (F7)', () => {
  it('fanOutProducer sends id=producer.id (not pipeConsumer.id) in produce RPC', async () => {
    const { mgr, pm } = buildMgr();

    const producerId = 'src-producer-uuid-abc123';
    const producer = {
      id: producerId,
      closed: false,
      observer: { once() {} },
    };

    await mgr.fanOutProducer({ producer, roomId: 'arn:test', participantId: 'alice' });

    assert.strictEqual(pm._produceCalls.length, 1, 'expected exactly one produce RPC');
    const rpcPayload = pm._produceCalls[0];

    // The prescribed producer id MUST be the original producer's id.
    assert.strictEqual(
      rpcPayload.id,
      producerId,
      `RPC id should be producer.id="${producerId}", got "${rpcPayload.id}"`
    );
    // The pipe consumer's UUID (ends with -c) MUST NOT be sent as the id.
    assert.ok(
      !rpcPayload.id.endsWith('-c'),
      `RPC id must not be the consumer UUID (ending -c); got "${rpcPayload.id}"`
    );
    // originalProducerId and id should be the same — single source of truth.
    assert.strictEqual(
      rpcPayload.id,
      rpcPayload.originalProducerId,
      'id and originalProducerId should both equal producer.id'
    );
  });

  it('two concurrent fanOutProducer calls for the same producer carry the same id', async () => {
    // This is the double-delivery scenario. With the old code (id=consumer.id),
    // each concurrent fan-out would have a DIFFERENT consumer UUID and both
    // would pass the idempotency guard — creating two pipe producers. With the
    // fix (id=producer.id), both carry the same id and the second call hits
    // the idempotency guard correctly.
    const { mgr, pm } = buildMgr();

    const producerId = 'src-producer-concurrent-xyz';
    const producer = {
      id: producerId,
      closed: false,
      observer: { once() {} },
    };

    // Simulate two concurrent fan-out attempts for the same producer.
    await Promise.all([
      mgr.fanOutProducer({ producer, roomId: 'arn:test', participantId: 'bob' }),
      mgr.fanOutProducer({ producer, roomId: 'arn:test', participantId: 'bob' }),
    ]);

    // Both RPCs should have been sent (the source side doesn't deduplicate;
    // dedup happens on the receiver). But both must carry the SAME id.
    assert.ok(pm._produceCalls.length >= 1, 'expected at least one produce RPC');
    for (const call of pm._produceCalls) {
      assert.strictEqual(
        call.id,
        producerId,
        `every RPC must carry id=producer.id="${producerId}"; got "${call.id}"`
      );
    }
  });

  it('handleRemoteProduce idempotency guard deduplicates on producer.id', async () => {
    // End-to-end: sender sends id=producer.id, receiver deduplicates on same.
    // Both fan-out deliveries carry the same `id` so the second call hits the
    // settled-idempotency guard and does NOT call produce() twice.
    const producedIds = new Set();
    const pipeTransport = {
      async produce({ id }) {
        if (producedIds.has(id)) {
          throw new Error(`Channel request handler with ID ${id} already exists [method:transport.produce]`);
        }
        producedIds.add(id);
        return {
          id,
          kind: 'video',
          observer: { once() {} },
        };
      },
    };

    const mgr = new MeshPipeManager({
      nodeId: 'sfu-B',
      router: { id: 'router-1' },
      transportManager: {
        getPipeTransport: () => ({ transport: pipeTransport }),
        pipeTransports: new Map(),
      },
      coordination: { isConnected: () => false, getMembers: async () => [] },
      redisMesh: null,
    });
    mgr.pipes.set('sfu-A', { localTransportId: 'pipe-t-1' });

    const producerId = 'src-producer-dedup-test';

    const r1 = await mgr.handleRemoteProduce({
      sourceNodeId: 'sfu-A',
      originalProducerId: producerId,
      id: producerId,   // sender now sends producer.id as id
      kind: 'video',
      rtpParameters: { codecs: [] },
      paused: false,
      roomId: 'arn:test',
      participantId: 'alice',
    });

    // Second delivery (duplicate fan-out from same source) — same id.
    const r2 = await mgr.handleRemoteProduce({
      sourceNodeId: 'sfu-A',
      originalProducerId: producerId,
      id: producerId,   // same id → hits settled guard
      kind: 'video',
      rtpParameters: { codecs: [] },
      paused: false,
      roomId: 'arn:test',
      participantId: 'alice',
    });

    assert.strictEqual(r1.id, producerId, 'first produce returns producer.id');
    assert.strictEqual(r2.id, producerId, 'idempotent retry returns same id');
    assert.strictEqual(producedIds.size, 1, 'produce() must be called exactly once');
  });
});
