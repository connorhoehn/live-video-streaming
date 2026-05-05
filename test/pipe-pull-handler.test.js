/**
 * Unit tests for src/mesh/PipePullHandler.js
 *
 * Tests the cross-pod pipe-pull request handler that responds when a remote
 * node needs to pull a producer from this node via PeerMessaging.
 */

const assert = require('assert');
const PipePullHandler = require('../src/mesh/PipePullHandler');


function makeMockClusterAdapter({ aliveNodes = [] } = {}) {
  return {
    peer: {
      _handlers: new Map(),
      onPeerRequest(topic, handler) {
        this._handlers.set(topic, handler);
        return () => this._handlers.delete(topic);
      },
      simulateRequest(topic, payload) {
        const handler = this._handlers.get(topic);
        if (!handler) return Promise.reject(new Error(`No handler for ${topic}`));
        return handler({ payload });
      }
    },
    getAliveNodes: () => aliveNodes,
  };
}

function makeMockTransportManager({ producers = {}, pipeTransports = {} } = {}) {
  return {
    getProducer(id) { return producers[id] || null; },
    getPipeTransport(id) { return pipeTransports[id] || null; },
  };
}

function makeMockMeshPipeManager({ pipes = {} } = {}) {
  return {
    pipes: new Map(Object.entries(pipes)),
    ensurePipe: () => Promise.resolve(),
  };
}

function makeMockRoomManager({ rooms = {} } = {}) {
  return {
    getRoom(roomId) { return rooms[roomId] || null; },
  };
}

async function run() {
  console.log('  ✓ starts and registers sfu:pipe:pull handler');
  {
    const ca = makeMockClusterAdapter();
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: makeMockMeshPipeManager(),
      transportManager: makeMockTransportManager(),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start();
    assert.ok(ca.peer._handlers.has('sfu:pipe:pull'));
    handler.stop();
    assert.ok(!ca.peer._handlers.has('sfu:pipe:pull'));
  }

  console.log('  ✓ throws when producer not found locally');
  {
    const ca = makeMockClusterAdapter();
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: makeMockMeshPipeManager(),
      transportManager: makeMockTransportManager({ producers: {} }),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start();
    let err1;
    try { await ca.peer.simulateRequest('sfu:pipe:pull', { producerId: 'missing-id', channelArn: 'arn:test', kind: 'video', requesterNodeId: 'sfu-1' }); }
    catch (e) { err1 = e; }
    assert.ok(err1 && /not found locally/.test(err1.message), `expected 'not found locally', got: ${err1?.message}`);
    handler.stop();
  }

  console.log('  ✓ throws when requester node not in cluster membership');
  {
    const ca = makeMockClusterAdapter({ aliveNodes: [
      { nodeId: 'sfu-0', host: '10.0.0.1', port: 3001 },
    ]});
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: makeMockMeshPipeManager(),
      transportManager: makeMockTransportManager({
        producers: { 'prod-1': { id: 'prod-1' } }
      }),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start();
    let err2;
    try { await ca.peer.simulateRequest('sfu:pipe:pull', { producerId: 'prod-1', channelArn: 'arn:test', kind: 'video', requesterNodeId: 'sfu-2' }); }
    catch (e) { err2 = e; }
    assert.ok(err2 && /not found in cluster/.test(err2.message), `expected 'not found in cluster', got: ${err2?.message}`);
    handler.stop();
  }

  console.log('  ✓ throws when pipe cannot be established');
  {
    const ca = makeMockClusterAdapter({ aliveNodes: [
      { nodeId: 'sfu-0', host: '10.0.0.1', port: 3001 },
      { nodeId: 'sfu-1', host: '10.0.0.2', port: 3001 },
    ]});
    const mpm = makeMockMeshPipeManager({ /* no pipes */ });
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: mpm,
      transportManager: makeMockTransportManager({
        producers: { 'prod-1': { id: 'prod-1' } }
      }),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start();
    let threw = false;
    try {
      await ca.peer.simulateRequest('sfu:pipe:pull', {
        producerId: 'prod-1',
        channelArn: 'arn:test',
        kind: 'video',
        requesterNodeId: 'sfu-1',
      });
    } catch (err) {
      threw = true;
      assert.ok(/Could not establish pipe/.test(err.message), `unexpected: ${err.message}`);
    }
    assert.ok(threw, 'should have thrown');
    handler.stop();
  }

  console.log('  ✓ returns piped consumer info on success');
  {
    const ca = makeMockClusterAdapter({ aliveNodes: [
      { nodeId: 'sfu-0', host: '10.0.0.1', port: 3001 },
      { nodeId: 'sfu-1', host: '10.0.0.2', port: 3001 },
    ]});
    const mockTransport = {
      consume: async ({ producerId }) => ({
        id: `consumer-of-${producerId}`,
        kind: 'video',
        rtpParameters: { codecs: [], encodings: [] },
        producerPaused: false,
      })
    };
    const mpm = makeMockMeshPipeManager({
      pipes: { 'sfu-1': { localTransportId: 'pipe-tr-1' } }
    });
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: mpm,
      transportManager: makeMockTransportManager({
        producers: { 'prod-1': { id: 'prod-1' } },
        pipeTransports: { 'pipe-tr-1': { transport: mockTransport } }
      }),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start();
    const result = await ca.peer.simulateRequest('sfu:pipe:pull', {
      producerId: 'prod-1',
      channelArn: 'arn:test',
      kind: 'video',
      requesterNodeId: 'sfu-1',
    });
    assert.strictEqual(result.id, 'consumer-of-prod-1');
    assert.strictEqual(result.kind, 'video');
    assert.strictEqual(result.originalProducerId, 'prod-1');
    assert.strictEqual(result.sourceNodeId, 'sfu-0');
    assert.strictEqual(result.paused, false);
    handler.stop();
  }

  console.log('  ✓ resolves participant from room manager');
  {
    const ca = makeMockClusterAdapter({ aliveNodes: [
      { nodeId: 'sfu-0', host: '10.0.0.1', port: 3001 },
      { nodeId: 'sfu-1', host: '10.0.0.2', port: 3001 },
    ]});
    const mockTransport2 = {
      consume: async () => ({
        id: 'consumer-1', kind: 'video',
        rtpParameters: {}, producerPaused: false,
      })
    };
    const mpm2 = makeMockMeshPipeManager({
      pipes: { 'sfu-1': { localTransportId: 'pipe-tr-1' } }
    });
    const rm = makeMockRoomManager({
      rooms: {
        'arn:test': {
          participants: {
            'streamer-1': { producers: { 'prod-1': { id: 'prod-1', kind: 'video' } } }
          }
        }
      }
    });
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: mpm2,
      transportManager: makeMockTransportManager({
        producers: { 'prod-1': { id: 'prod-1' } },
        pipeTransports: { 'pipe-tr-1': { transport: mockTransport2 } }
      }),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.setRoomManager(rm);
    handler.start();
    const result = await ca.peer.simulateRequest('sfu:pipe:pull', {
      producerId: 'prod-1',
      channelArn: 'arn:test',
      kind: 'video',
      requesterNodeId: 'sfu-1',
    });
    assert.strictEqual(result.participantId, 'streamer-1');
    assert.strictEqual(result.roomId, 'arn:test');
    handler.stop();
  }

  console.log('  ✓ no-ops when peer messaging not available');
  {
    const ca = { peer: null, getAliveNodes: () => [] };
    const handler = new PipePullHandler({
      clusterAdapter: ca,
      meshPipeManager: makeMockMeshPipeManager(),
      transportManager: makeMockTransportManager(),
      router: {},
      nodeId: 'sfu-0',
    });
    handler.start(); // should not throw
    handler.stop();
  }

  console.log('pipe-pull-handler: all passed');
}

run().then(() => {
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
}).catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
