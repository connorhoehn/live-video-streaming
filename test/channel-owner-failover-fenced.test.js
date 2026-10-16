/**
 * Channel-owner failover under the fenced lease (lane V1).
 *
 * Several in-process SFU nodes share one Redis (an in-memory port that runs
 * distributed-core's own FencedLease scripts), one entity registry and one
 * peer-messaging bus. Each node runs the real ChannelRouter (FencedLease
 * channel ownership) and the real MeshPipeManager (pipe setup + remote
 * produce) over a small fake of the mediasoup pipe-transport surface.
 *
 * The scenario: sfu-a owns a room and pipes its publisher to the viewer pod
 * sfu-z. sfu-a is killed (network and Redis gone). Its lease fences by its
 * own deadline and expires in Redis; the failure detector orphans its
 * registry handle. Two survivors race to take the room. The test proves:
 *
 *   - ownership moves exactly once (one acquire after the kill, one
 *     `ownershipGained`, the fencing counter advanced by exactly one);
 *   - the new owner's pipes are rebuilt idempotently (repeated and
 *     concurrent fan-outs leave one pipe and one producer on the viewer);
 *   - no orphaned pipe or producer of the dead owner survives on the viewer,
 *     even though the viewer has not yet heard that sfu-a died;
 *   - when sfu-a comes back with its stale token it cannot write: its own
 *     fence refuses the fan-out, a replayed in-flight produce is rejected by
 *     the viewer's high-water mark, a pod that never saw the new owner
 *     rejects it against Redis, and a re-claim does not flap ownership back.
 *
 * No Docker, no real Redis, no mediasoup.
 */

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const ChannelRouter = require('../src/cluster/ChannelRouter');
const MeshPipeManager = require('../src/mesh/MeshPipeManager');
const FencedLeaseStore = require('../src/cluster/FencedLeaseStore');
const { FakeLeaseRedis } = require('./helpers/fake-lease-redis');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/failover-room';
const LEASE_MS = 300;
const LEASE_PREFIX = 'lvs:lock:channel-owner:';

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

// ── shared fabric ─────────────────────────────────────────────────────────

/** Shared entity registry (the CRDT ResourceRouter), one view per node. */
class SharedRegistry {
  constructor() {
    this.handles = new Map();
    this.version = 0;
    this.views = new Map();
  }
  view(node) {
    const reg = this;
    const v = new EventEmitter();
    Object.assign(v, {
      isLocal: (rid) => (reg.handles.get(rid) || {}).ownerNodeId === node.id,
      async claim(rid, opts = {}) {
        if (!node.up) throw new Error('node down');
        if (reg.handles.has(rid)) throw new Error(`Resource ${rid} already owned`);
        reg.version += 1;
        const h = { resourceId: rid, ownerNodeId: node.id, version: reg.version, claimedAt: Date.now(), metadata: opts.metadata };
        reg.handles.set(rid, h);
        return h;
      },
      async release(rid) {
        if (!node.up) throw new Error('node down');
        const h = reg.handles.get(rid);
        if (h && h.ownerNodeId === node.id) reg.handles.delete(rid);
      },
      async route(rid) {
        const h = reg.handles.get(rid);
        return h ? { nodeId: h.ownerNodeId } : null;
      },
      getAllResources: () => [...reg.handles.values()],
      getOwnedResources: () => [...reg.handles.values()].filter((h) => h.ownerNodeId === node.id),
    });
    this.views.set(node.id, v);
    return v;
  }
  /** Failure detector: drop the dead node's handles; tell only `notify` now. */
  orphan(deadId, notify) {
    const dropped = [];
    for (const [rid, h] of this.handles) {
      if (h.ownerNodeId === deadId) { this.handles.delete(rid); dropped.push(h); }
    }
    for (const id of notify) for (const h of dropped) this.views.get(id).emit('resource:orphaned', h);
    return dropped;
  }
}

/** Peer messaging between nodes; a down node neither sends nor receives. */
class Bus {
  constructor() { this.nodes = new Map(); this.produces = []; }
  messaging(from) {
    return {
      requestPeer: (to, topic, payload) => this.request(from, to, topic, payload),
      sendToPeer: (to, topic, payload) => this.request(from, to, topic, payload).then(() => undefined),
    };
  }
  async request(from, to, topic, payload) {
    const src = this.nodes.get(from);
    const dst = this.nodes.get(to);
    if (!src || !src.up || !dst || !dst.up) throw new Error(`peer ${to} unreachable from ${from}`);
    if (topic === 'mesh.pipe.handshake') return dst.mpm.handleHandshake(payload);
    if (topic === 'mesh.pipe.produce') {
      this.produces.push({ from, to, id: payload.id, fenceToken: payload.fenceToken });
      return dst.mpm.handleRemoteProduce(payload);
    }
    if (topic === 'mesh.pipe.reset') {
      dst.mpm.evictPipe(payload.sourceNodeId, 'reset from peer', { sendReset: false });
      return null;
    }
    throw new Error(`unknown topic ${topic}`);
  }
}

/** Minimal mediasoup pipe-transport/producer surface MeshPipeManager touches. */
function makeMedia(nodeId) {
  const producers = new Map();
  const pipeTransports = new Map();
  let seq = 0;
  const media = { producers, pipeTransports, produceCalls: [] };

  function makeProducer(id, kind, appData) {
    const p = new EventEmitter();
    Object.assign(p, {
      id, kind, appData, closed: false, observer: new EventEmitter(),
      close() { if (p.closed) return; p.closed = true; p.observer.emit('close'); },
    });
    return p;
  }
  media.publish = (id, kind = 'video') => {
    const p = makeProducer(id, kind, { participantId: 'publisher' });
    producers.set(id, p);
    p.observer.once('close', () => producers.delete(id));
    return p;
  };

  media.transportManager = {
    pipeTransports,
    async createPipeTransport({ destinationNode }) {
      seq += 1;
      const id = `${nodeId}-pipe-${seq}`;
      const transport = {
        id, closed: false, remoteNode: destinationNode, observer: new EventEmitter(), producers: new Map(),
        close() {
          if (transport.closed) return;
          transport.closed = true;
          for (const p of [...transport.producers.values()]) p.close();
          transport.observer.emit('close');
        },
        async consume({ producerId }) {
          const src = producers.get(producerId);
          if (!src || src.closed) throw new Error(`producer ${producerId} not found`);
          return { id: `${producerId}-consumer-${seq}`, kind: src.kind, rtpParameters: { codecs: [] }, producerPaused: false };
        },
        async produce({ id, kind, appData }) {
          if (transport.closed) throw new Error('transport closed');
          if (transport.producers.has(id)) {
            throw new Error(`Channel request handler with ID ${id} already exists [method:transport.produce]`);
          }
          media.produceCalls.push({ id, transportId: transport.id, sourceNodeId: appData && appData.sourceNodeId });
          const p = makeProducer(id, kind, appData);
          transport.producers.set(id, p);
          producers.set(id, p);
          p.observer.once('close', () => { transport.producers.delete(id); producers.delete(id); });
          return p;
        },
      };
      const entry = { transport, ip: '127.0.0.1', port: 40000 + seq, srtpParameters: null };
      pipeTransports.set(id, entry);
      return { id, ip: entry.ip, port: entry.port, srtpParameters: null, transport };
    },
    async connectPipeTransport() {},
    getPipeTransport: (id) => pipeTransports.get(id),
    getProducer: (id) => producers.get(id),
    getPipeTransportCount: () => pipeTransports.size,
  };
  media.openPipesTo = (remoteId) => [...pipeTransports.values()]
    .filter((e) => !e.transport.closed && e.transport.remoteNode === remoteId).length;
  return media;
}

/** One SFU node: real ChannelRouter + real MeshPipeManager. */
function makeNode(id, { fabric, viewerPods }) {
  const node = { id, up: true, hung: [] };
  // Per-node Redis port: when the node is down its commands hang (a dead
  // process / a partition) and are cut when it comes back.
  const port = {
    command: (...args) => {
      if (!node.up) return new Promise((_, reject) => node.hung.push(reject));
      return fabric.redis.command(...args);
    },
  };
  node.store = new FencedLeaseStore({ redis: port, keyPrefix: LEASE_PREFIX, leaseMs: LEASE_MS });
  node.view = fabric.registry.view(node);
  const membership = () => {
    const m = new Map();
    for (const n of fabric.bus.nodes.values()) {
      if (n.up) m.set(n.id, { id: n.id, status: 'ALIVE', metadata: { tags: { browserUrl: `http://${n.id}` } } });
    }
    return m;
  };
  node.cm = new EventEmitter();
  node.cm.getMembership = membership;
  node.router = new ChannelRouter({
    cluster: { router: node.view, clusterManager: node.cm },
    nodeId: id,
    leaseStore: node.store,
    ttlMs: LEASE_MS,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
  });
  node.media = makeMedia(id);
  node.mpm = new MeshPipeManager({
    nodeId: id,
    router: { id: `${id}-router` },
    transportManager: node.media.transportManager,
    coordination: {
      isConnected: () => node.up,
      getMembers: async () => [...fabric.bus.nodes.values()].filter((n) => n.up).map((n) => ({ id: n.id, host: n.id, port: 0 })),
      getMember: async (mid) => {
        const n = fabric.bus.nodes.get(mid);
        return n && n.up ? { id: n.id, host: n.id, port: 0 } : null;
      },
    },
    peerMessaging: fabric.bus.messaging(id),
    roomMembership: { getViewerPodsForArn: async () => new Set(viewerPods) },
  });
  node.mpm.setOwnershipFence(node.router);
  node.mpm.setClusterManager(node.cm);
  // app.js wiring: orphaned channel → tear down only the dead owner's pipes.
  node.view.on('resource:orphaned', (h) => {
    const arn = h.resourceId.slice('channels:'.length);
    node.mpm.teardownPipesForRoom(arn, { sourceNodeId: h.ownerNodeId });
  });
  node.kill = () => { node.up = false; };
  node.revive = () => {
    node.up = true;
    for (const reject of node.hung.splice(0)) reject(new Error('connection lost'));
  };
  fabric.bus.nodes.set(id, node);
  return node;
}

function pipedFrom(node, sourceNodeId) {
  return [...node.mpm.pipedProducers.values()].filter((i) => i.sourceNodeId === sourceNodeId && i.roomId === ARN);
}

// ── the scenario ──────────────────────────────────────────────────────────

describe('channel owner failover — fenced lease (lane V1)', () => {
  const fabric = { redis: new FakeLeaseRedis(), registry: new SharedRegistry(), bus: new Bus() };
  const viewerPods = ['sfu-z'];
  let A, B, D, Z;
  let t1;
  let pA;
  let winner;
  let loser;
  let pW;
  const gained = [];

  before(() => {
    A = makeNode('sfu-a', { fabric, viewerPods });
    B = makeNode('sfu-b', { fabric, viewerPods });
    D = makeNode('sfu-d', { fabric, viewerPods });
    Z = makeNode('sfu-z', { fabric, viewerPods });
  });

  after(async () => {
    for (const n of [A, B, D, Z]) {
      n.mpm.stop();
      for (const e of n.router._claims.values()) if (e.lease) e.lease.fence('manual', 'test teardown');
    }
  });

  it('the first owner claims the room with a fencing token and pipes its publisher to the viewer', async () => {
    const r = await A.router.claim(ARN, { hopCount: 1 });
    assert.equal(r.owned, true);
    assert.ok(Number.isSafeInteger(r.fencingToken) && r.fencingToken > 0);
    t1 = r.fencingToken;

    pA = A.media.publish('producer-from-a');
    await A.mpm.fanOutProducer({ producer: pA, roomId: ARN, participantId: 'publisher' });

    assert.equal(pipedFrom(Z, 'sfu-a').length, 1, 'viewer has the owner\'s piped producer');
    assert.equal(pipedFrom(Z, 'sfu-a')[0].fenceToken, t1, 'piped producer is stamped with the owner token');
    assert.equal(Z.media.openPipesTo('sfu-a'), 1);
    assert.equal(fabric.bus.produces.at(-1).fenceToken, t1, 'produce RPC carries the token');
  });

  it('the owner is killed: its lease fences by its own deadline and expires in Redis', async () => {
    const lease = A.router._claims.get(ARN).lease;
    A.kill();
    await waitFor(() => lease.isFenced(), { timeoutMs: LEASE_MS * 3 });
    assert.equal(lease.fencedBy.reason, 'expired');
    await waitFor(async () => (await fabric.redis.command('GET', LEASE_PREFIX + ARN)) === null,
      { timeoutMs: LEASE_MS * 3 });
    // The killed pod no longer counts itself as owner for any write.
    assert.equal(A.router.checkWrite(ARN).ok, false);
    assert.equal(A.router.fencingToken(ARN), null);
  });

  it('ownership moves exactly once when two survivors race for it', async () => {
    for (const n of [B, D, Z]) n.router.on('ownershipGained', (e) => gained.push({ node: n.id, ...e }));
    // Failure detector: the survivors that race see the orphan; the viewer
    // does not yet (gossip lag) — its cleanup must not depend on it.
    fabric.registry.orphan('sfu-a', ['sfu-b', 'sfu-d']);

    const results = await Promise.all([
      B.router.claim(ARN, { hopCount: 1 }),
      D.router.claim(ARN, { hopCount: 1 }),
      B.router.claim(ARN, { hopCount: 1 }),
      D.router.claim(ARN, { hopCount: 1 }),
    ]);
    const owners = new Set(results.filter((r) => r.owned).map((r, i) => r.ownerNodeId || i));
    assert.equal(owners.size, 1, `exactly one survivor owns the room: ${JSON.stringify(results)}`);
    winner = results.find((r) => r.owned).ownerNodeId === 'sfu-b' ? B : D;
    loser = winner === B ? D : B;
    for (const r of results) {
      if (!r.owned) assert.equal(r.ownerNodeId, winner.id, 'the loser is pointed at the winner');
    }

    // Repeated claims are idempotent and never re-acquire.
    await winner.router.claim(ARN, { hopCount: 1 });
    await loser.router.claim(ARN, { hopCount: 1 });

    assert.equal(gained.length, 1, `one ownershipGained across the cluster: ${JSON.stringify(gained)}`);
    assert.equal(gained[0].node, winner.id);
    const t2 = winner.router.fencingToken(ARN);
    assert.equal(t2, t1 + 1, 'exactly one acquire since the dead owner\'s');
    assert.equal(await winner.store.currentToken(ARN), t2);
    assert.equal(await fabric.redis.command('GET', LEASE_PREFIX + ARN), `${winner.id}:${ARN}`);
    assert.equal(await winner.router.getOwnerNodeId(ARN), winner.id);
  });

  it('the new owner rebuilds pipes idempotently and retires the dead owner\'s orphans on the viewer', async () => {
    const t2 = winner.router.fencingToken(ARN);
    pW = winner.media.publish('producer-from-new-owner');
    const before = Z.media.produceCalls.length;
    // The publisher's reconnect, a late-join re-fan and a retry all land at once.
    await Promise.all([
      winner.mpm.fanOutProducer({ producer: pW, roomId: ARN, participantId: 'publisher' }),
      winner.mpm.fanOutProducer({ producer: pW, roomId: ARN, participantId: 'publisher' }),
      winner.mpm.fanOutProducer({ producer: pW, roomId: ARN, participantId: 'publisher' }),
    ]);
    await winner.mpm.fanOutProducer({ producer: pW, roomId: ARN, participantId: 'publisher' });

    const made = Z.media.produceCalls.slice(before).filter((c) => c.id === pW.id);
    assert.equal(made.length, 1, 'one producer created on the viewer for the new owner\'s stream');
    assert.equal(Z.media.openPipesTo(winner.id), 1, 'one pipe transport from the new owner on the viewer');
    assert.equal(winner.media.openPipesTo('sfu-z'), 1, 'one pipe transport to the viewer on the new owner');
    assert.equal(winner.mpm.pipes.size, 1);
    const fresh = pipedFrom(Z, winner.id);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].fenceToken, t2);

    // The dead owner's piped producer is gone from the viewer although the
    // viewer has not been told sfu-a died: the larger token retired it.
    assert.equal(pipedFrom(Z, 'sfu-a').length, 0, 'no orphaned piped producer of the dead owner');
    assert.equal(Z.media.producers.has('producer-from-a'), false);
    assert.equal(Z.mpm.hasPipedProducerForArn(ARN), true);
  });

  it('once membership catches up, no pipe of the dead owner survives and the late orphan event spares the new owner', async () => {
    Z.cm.emit('member:left', 'sfu-a');
    assert.equal(Z.mpm.pipes.has('sfu-a'), false);
    assert.equal(Z.media.openPipesTo('sfu-a'), 0, 'dead owner\'s pipe transport closed on the viewer');

    // The registry's orphan event finally reaches the viewer.
    fabric.registry.views.get('sfu-z')
      .emit('resource:orphaned', { resourceId: `channels:${ARN}`, ownerNodeId: 'sfu-a' });
    await new Promise((r) => setImmediate(r));
    assert.equal(pipedFrom(Z, winner.id).length, 1, 'new owner\'s producer survives the stale orphan event');
    const all = [...Z.mpm.pipedProducers.values()].filter((i) => i.roomId === ARN);
    assert.deepEqual(all.map((i) => i.sourceNodeId), [winner.id], 'only the new owner\'s media remains');
  });

  it('the old owner comes back and cannot write with its stale token', async () => {
    A.revive();
    const producesBefore = fabric.bus.produces.length;

    // 1. Its own fence refuses the fan-out: nothing is sent.
    await A.mpm.fanOutProducer({ producer: pA, roomId: ARN, participantId: 'publisher' });
    assert.equal(fabric.bus.produces.length, producesBefore, 'a fenced owner sends no produce');
    assert.equal(A.router.checkWrite(ARN, t1).ok, false);

    // 2. A produce it sent before it was cut off, delivered late, is
    //    rejected by the viewer's high-water mark.
    const zBefore = Z.media.produceCalls.length;
    await assert.rejects(
      Z.mpm.handleRemoteProduce({
        sourceNodeId: 'sfu-a', originalProducerId: 'late-from-a', id: 'late-from-a', kind: 'video',
        rtpParameters: {}, paused: false, roomId: ARN, participantId: 'publisher', fenceToken: t1,
      }),
      /stale fencing token/,
    );
    assert.equal(Z.media.produceCalls.length, zBefore, 'no producer created for the stale owner');

    // 3. A pod that never saw the new owner rejects it against Redis.
    const Y = makeNode('sfu-y', { fabric, viewerPods });
    await assert.rejects(
      Y.mpm.handleRemoteProduce({
        sourceNodeId: 'sfu-a', originalProducerId: 'late-from-a', id: 'late-from-a', kind: 'video',
        rtpParameters: {}, paused: false, roomId: ARN, participantId: 'publisher', fenceToken: t1,
      }),
      /stale fencing token/,
    );
    assert.equal(Y.media.produceCalls.length, 0);
    Y.mpm.stop();

    // 4. Re-claiming does not flap ownership back; no new token is minted.
    const tokenBefore = await fabric.redis.command('GET', `${LEASE_PREFIX}${ARN}:fence`);
    const r = await A.router.claim(ARN, { hopCount: 1 });
    assert.equal(r.owned, false);
    assert.equal(r.ownerNodeId, winner.id);
    assert.equal(await fabric.redis.command('GET', `${LEASE_PREFIX}${ARN}:fence`), tokenBefore);
    assert.equal(gained.length, 1, 'still exactly one ownership move');

    // 5. Its late-join recovery no longer re-fans the room.
    assert.equal(A.mpm._localArnProducers.has(ARN), false);

    // The new owner is unaffected.
    assert.equal(winner.router.checkWrite(ARN).ok, true);
    assert.equal(pipedFrom(Z, winner.id).length, 1);
  });
});
