/**
 * Piped producers are actually closed:
 *   - room teardown, member-left and fencing close the mediasoup Producer
 *     created on the pipe transport (transportManager.getProducer() never
 *     finds those), so `producerUnpiped` fires and the pipe is no longer
 *     pinned open by a dead producer;
 *   - when the ORIGIN producer closes, the origin sends `mesh.pipe.close`
 *     to every peer it piped the producer to, and the receiver closes its
 *     copy (idempotent, only for the node that piped it, also when the
 *     close overtakes the produce);
 *   - a peer rejecting a produce for an unsupported codec (older build
 *     during a rolling deploy) does not count as a pipe failure.
 *
 * In-process fakes only. Run:
 *   node --test test/mesh/MeshPipeManager-piped-producer-close.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const MeshPipeManager = require('../../src/mesh/MeshPipeManager');

function makeProducer(id, kind = 'video') {
  const observer = new EventEmitter();
  return {
    id,
    kind,
    closed: false,
    observer,
    close() {
      if (this.closed) return;
      this.closed = true;
      observer.emit('close');
    },
  };
}

function makePipeTransport() {
  const producers = new Map();
  let release = null;
  const t = {
    id: 'pipe-t',
    closed: false,
    producers,
    produceCalls: 0,
    // When set, produce() waits until releaseProduce() is called.
    holdProduce: false,
    releaseProduce() { if (release) release(); },
    async produce({ id, kind }) {
      t.produceCalls += 1;
      if (t.holdProduce) await new Promise((r) => { release = r; });
      const p = makeProducer(id, kind);
      producers.set(id, p);
      return p;
    },
    async consume({ producerId }) {
      return { id: `pc-${producerId}`, kind: 'video', rtpParameters: { codecs: [] }, producerPaused: false };
    },
    close() { this.closed = true; },
    observer: { once() {} },
  };
  return t;
}

function makePeerMessaging({ produceError = null } = {}) {
  const sent = [];
  return {
    sent,
    async requestPeer(peerId, topic, payload) {
      if (topic === 'mesh.pipe.produce') {
        if (produceError) throw new Error(produceError);
        return { id: payload.id };
      }
      return null;
    },
    async sendToPeer(peerId, topic, payload) { sent.push({ peerId, topic, payload }); },
  };
}

function makeDispatcher() {
  const handlers = new Map();
  return {
    handlers,
    handle(topic, fn) { handlers.set(topic, fn); },
    handleRequest(topic, fn) { handlers.set(topic, fn); },
    start() {},
  };
}

function buildManager({ nodeId = 'sfu-1', peerMessaging, ownershipFence, members } = {}) {
  const pipeTransport = makePipeTransport();
  const pipeTransports = new Map([['pipe-t', { transport: pipeTransport }]]);
  const transportManager = {
    pipeTransports,
    getPipeTransport: (tid) => pipeTransports.get(tid),
    // Mirrors production: only WebRTC producers are indexed here.
    getProducer: () => null,
  };
  const memberList = members || [{ id: nodeId }, { id: 'sfu-0' }, { id: 'sfu-2' }];
  const dispatcher = makeDispatcher();
  const mgr = new MeshPipeManager({
    nodeId,
    router: { id: 'r' },
    transportManager,
    coordination: {
      isConnected: () => true,
      getMembers: async () => memberList,
      getMember: async (id) => memberList.find((m) => m.id === id) || null,
    },
    peerMessaging: peerMessaging || makePeerMessaging(),
    peerDispatcher: dispatcher,
    ownershipFence,
  });
  mgr._registerDispatcherHandlers();
  for (const remote of ['sfu-0', 'sfu-2']) {
    mgr.pipes.set(remote, { localTransportId: 'pipe-t', failures: 0 });
  }
  return { mgr, pipeTransport, dispatcher, transportManager };
}

function produceArgs(overrides = {}) {
  return {
    sourceNodeId: 'sfu-0', originalProducerId: 'orig-1', id: 'orig-1', kind: 'video',
    rtpParameters: { codecs: [] }, paused: false, roomId: 'arn:room', participantId: 'alice',
    ...overrides,
  };
}

function collectUnpiped(mgr) {
  const events = [];
  mgr.on('producerUnpiped', (e) => events.push(e));
  return events;
}

describe('teardown closes the piped mediasoup Producer', () => {
  it('teardownPipesForRoom closes it and emits producerUnpiped', async () => {
    const { mgr, pipeTransport } = buildManager();
    const unpiped = collectUnpiped(mgr);
    await mgr.handleRemoteProduce(produceArgs());
    const closed = await mgr.teardownPipesForRoom('arn:room');
    assert.strictEqual(closed, 1);
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true, 'Producer must be closed, not just forgotten');
    assert.strictEqual(unpiped.length, 1);
    assert.strictEqual(unpiped[0].producerId, 'orig-1');
    assert.strictEqual(mgr.pipedProducers.size, 0);
    assert.strictEqual(mgr.hasPipedProducerForArn('arn:room'), false);
    assert.strictEqual(mgr._pipedProducerHandles.size, 0);
  });

  it('member-left closes the departed node\'s piped Producers only', async () => {
    const { mgr, pipeTransport } = buildManager();
    await mgr.handleRemoteProduce(produceArgs());
    await mgr.handleRemoteProduce(produceArgs({ sourceNodeId: 'sfu-2', originalProducerId: 'orig-2', id: 'orig-2' }));
    mgr._teardownPipesForNode('sfu-0');
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true);
    assert.strictEqual(pipeTransport.producers.get('orig-2').closed, false);
    assert.deepStrictEqual([...mgr.pipedProducers.keys()], ['orig-2']);
  });

  it('a newer fencing token closes the superseded owner\'s piped Producers', async () => {
    const fence = { checkWrite: () => ({ ok: true, token: null }), isCurrentToken: async () => true };
    const { mgr, pipeTransport } = buildManager({ ownershipFence: fence });
    await mgr.handleRemoteProduce(produceArgs({ fenceToken: 1 }));
    await mgr.handleRemoteProduce(produceArgs({ sourceNodeId: 'sfu-2', originalProducerId: 'orig-2', id: 'orig-2', fenceToken: 2 }));
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true);
    assert.strictEqual(pipeTransport.producers.get('orig-2').closed, false);
  });

  it('a closed piped producer no longer pins its pipe against the idle sweep', async () => {
    const { mgr, pipeTransport } = buildManager();
    await mgr.handleRemoteProduce(produceArgs());
    mgr._pipeIdleTtlMs = 1;
    mgr._pipeActivity.set('sfu-0', Date.now() - 1000);
    mgr._pipeActivity.set('sfu-2', Date.now());
    mgr._sweepIdlePipes();
    assert.ok(mgr.pipes.has('sfu-0'), 'pipe with a live piped producer is kept');
    await mgr.handleRemoteClose({ sourceNodeId: 'sfu-0', id: 'orig-1' });
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true);
    mgr._sweepIdlePipes();
    assert.strictEqual(mgr.pipes.has('sfu-0'), false, 'pipe is reaped once its producer closed');
  });
});

describe('mesh.pipe.close — receiver', () => {
  it('is registered as a one-way handler and closes the piped Producer (idempotent)', async () => {
    const { mgr, pipeTransport, dispatcher } = buildManager();
    const unpiped = collectUnpiped(mgr);
    await mgr.handleRemoteProduce(produceArgs());
    const handler = dispatcher.handlers.get('mesh.pipe.close');
    assert.strictEqual(typeof handler, 'function');
    await handler({ sourceNodeId: 'sfu-0', id: 'orig-1', roomId: 'arn:room' });
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true);
    assert.strictEqual(unpiped.length, 1);
    await handler({ sourceNodeId: 'sfu-0', id: 'orig-1', roomId: 'arn:room' });
    await handler({});
    assert.strictEqual(unpiped.length, 1, 'a repeated close emits nothing more');
  });

  it('ignores a close from a node that did not pipe the producer', async () => {
    const { mgr, pipeTransport } = buildManager();
    await mgr.handleRemoteProduce(produceArgs());
    const res = await mgr.handleRemoteClose({ sourceNodeId: 'sfu-2', id: 'orig-1' });
    assert.deepStrictEqual(res, { closed: false });
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, false);
    assert.ok(mgr.pipedProducers.has('orig-1'));
  });

  it('a close that overtakes its produce stops the produce from creating a producer', async () => {
    const { mgr, pipeTransport } = buildManager();
    await mgr.handleRemoteClose({ sourceNodeId: 'sfu-0', id: 'orig-1' });
    const res = await mgr.handleRemoteProduce(produceArgs());
    assert.strictEqual(res.closedAtOrigin, true);
    assert.strictEqual(pipeTransport.produceCalls, 0);
    assert.strictEqual(mgr.pipedProducers.size, 0);
    // A different origin's producer with another id is unaffected.
    await mgr.handleRemoteProduce(produceArgs({ id: 'orig-9', originalProducerId: 'orig-9' }));
    assert.ok(mgr.pipedProducers.has('orig-9'));
  });

  it('a close that arrives while the produce is in flight closes the producer once it exists', async () => {
    const { mgr, pipeTransport } = buildManager();
    pipeTransport.holdProduce = true;
    const producing = mgr.handleRemoteProduce(produceArgs());
    await new Promise((r) => setImmediate(r));
    const closing = mgr.handleRemoteClose({ sourceNodeId: 'sfu-0', id: 'orig-1' });
    pipeTransport.releaseProduce();
    await producing;
    assert.deepStrictEqual(await closing, { closed: true });
    assert.strictEqual(pipeTransport.producers.get('orig-1').closed, true);
    assert.strictEqual(mgr.pipedProducers.size, 0);
  });
});

describe('mesh.pipe.close — origin', () => {
  it('announces the close to every peer the producer was piped to', async () => {
    const peerMessaging = makePeerMessaging();
    const { mgr } = buildManager({ nodeId: 'sfu-1', peerMessaging });
    const producer = makeProducer('local-p');
    await mgr._fanOutToOne({ remote: { id: 'sfu-0' }, producer, roomId: 'arn:room', participantId: 'bob' });
    await mgr._fanOutToOne({ remote: { id: 'sfu-2' }, producer, roomId: 'arn:room', participantId: 'bob' });
    await mgr._fanOutToOne({ remote: { id: 'sfu-2' }, producer, roomId: 'arn:room', participantId: 'bob' });
    assert.deepStrictEqual(peerMessaging.sent, []);
    producer.close();
    await new Promise((r) => setImmediate(r));
    const closes = peerMessaging.sent.filter((m) => m.topic === 'mesh.pipe.close');
    assert.deepStrictEqual(closes.map((m) => m.peerId).sort(), ['sfu-0', 'sfu-2']);
    for (const m of closes) {
      assert.deepStrictEqual(m.payload, { sourceNodeId: 'sfu-1', id: 'local-p', roomId: 'arn:room' });
    }
    assert.strictEqual(mgr._fannedOutTo.size, 0, 'bookkeeping is dropped with the producer');
  });

  it('a peer without a mesh.pipe.close handler (older build) is still sent the message — delivery failure is only logged', async () => {
    const peerMessaging = makePeerMessaging();
    peerMessaging.sendToPeer = async () => { throw new Error('PeerNotFoundError'); };
    const { mgr } = buildManager({ nodeId: 'sfu-1', peerMessaging });
    const producer = makeProducer('local-p');
    await mgr._fanOutToOne({ remote: { id: 'sfu-0' }, producer, roomId: 'arn:room', participantId: 'bob' });
    assert.doesNotThrow(() => producer.close());
    await new Promise((r) => setImmediate(r));
  });
});

describe('fan-out failure accounting', () => {
  it('an "unsupported codec" rejection from a peer does not count against the shared pipe', async () => {
    const peerMessaging = makePeerMessaging({
      produceError: 'unsupported codec [mimeType:video/H264, payloadType:109]',
    });
    const { mgr } = buildManager({ nodeId: 'sfu-1', peerMessaging });
    for (let i = 0; i < 4; i++) {
      await mgr._fanOutToOne({ remote: { id: 'sfu-0' }, producer: makeProducer(`p-${i}`), roomId: 'arn:room', participantId: 'bob' });
    }
    assert.ok(mgr.pipes.has('sfu-0'), 'pipe must not be evicted');
    assert.strictEqual(mgr.pipes.get('sfu-0').failures, 0);
  });
});
