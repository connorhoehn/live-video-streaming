'use strict';

/**
 * Unit tests for pipe-produce and nodes API handlers (hub#1923)
 *
 * Covers:
 *   src/api/pipe-transports/pipe-produce.js
 *     Missing fields 400, transport not found 404, success with room
 *     registration 200, success without room/participant 200, error 500.
 *
 *   src/api/nodes/index.js (mockable routes; /probe skipped — makes HTTP calls)
 *     GET  /        — clusterAdapter path, metricsManager fallback, self-node inject
 *     POST /register-sfu — delegates to metricsManager.addSfuNode
 *     POST /select  — clusterAdapter path (best-node), metricsManager fallback, 503
 *
 * All deps are mocked — no Redis, mediasoup, or network required.
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const pipeProduce = require('../src/api/pipe-transports/pipe-produce');
const nodesRouter  = require('../src/api/nodes/index');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeReq({ params = {}, body = {}, query = {} } = {}) {
  return { params, body, query };
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(data)   { body = data;       return this; },
    _status: () => statusCode,
    _body:   () => body,
  };
  return res;
}

// ── pipe-produce ──────────────────────────────────────────────────────────────

function makeTransportManager({ pipeTransport = null } = {}) {
  return {
    getPipeTransport: () => pipeTransport,
  };
}

function makePipeTransport({ producerResult = null, produceError = null } = {}) {
  return {
    transport: {
      produce: async (opts) => {
        if (produceError) throw produceError;
        return producerResult || { id: 'prod-1', kind: opts.kind };
      },
    },
  };
}

function makeRoomManager() {
  const rooms = new Map();
  return {
    getRoom: (roomId) => rooms.get(roomId) || null,
    createRoom: async ({ roomId }) => {
      const room = { id: roomId, participants: {} };
      rooms.set(roomId, room);
      return room;
    },
    joinRoom: async (roomId, participantId, opts) => {
      const room = rooms.get(roomId);
      if (room) room.participants[participantId] = { id: participantId, ...opts };
    },
    addProducerToParticipant: async (roomId, participantId, producerId, info) => {},
  };
}

describe('POST /pipe-transports/:id/pipe-produce (pipe-produce)', () => {
  it('returns 400 when kind is missing', async () => {
    const handler = pipeProduce({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { rtpParameters: {} } }), res);
    assert.strictEqual(res._status(), 400);
    assert.ok(res._body().error.includes('Missing'));
  });

  it('returns 400 when rtpParameters is missing', async () => {
    const handler = pipeProduce({ transportManager: makeTransportManager(), roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { kind: 'video' } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 404 when pipe transport not found', async () => {
    const handler = pipeProduce({ transportManager: makeTransportManager({ pipeTransport: null }), roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-x' }, body: { kind: 'video', rtpParameters: {} } }), res);
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error.includes('pt-x'));
  });

  it('returns 200 and registers producer in room when roomId + participantId provided', async () => {
    let addedProducer = null;
    const pt = makePipeTransport({ producerResult: { id: 'prod-1', kind: 'video' } });
    const rm = makeRoomManager();
    rm.addProducerToParticipant = async (roomId, participantId, producerId, info) => {
      addedProducer = { roomId, participantId, producerId, info };
    };
    const handler = pipeProduce({ transportManager: makeTransportManager({ pipeTransport: pt }), roomManager: rm, nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({
      params: { transportId: 'pt-1' },
      body: { kind: 'video', rtpParameters: { codecs: [] }, originalProducerId: 'op-1', roomId: 'room-1', participantId: 'u1' },
    }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().id, 'prod-1');
    assert.strictEqual(res._body().kind, 'video');
    assert.ok(addedProducer, 'addProducerToParticipant should be called');
    assert.strictEqual(addedProducer.roomId, 'room-1');
    assert.strictEqual(addedProducer.producerId, 'prod-1');
  });

  it('returns 200 without room registration when no roomId', async () => {
    const pt = makePipeTransport({ producerResult: { id: 'prod-2', kind: 'audio' } });
    const handler = pipeProduce({ transportManager: makeTransportManager({ pipeTransport: pt }), roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({
      params: { transportId: 'pt-1' },
      body: { kind: 'audio', rtpParameters: {}, originalProducerId: 'op-2' },
    }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().id, 'prod-2');
  });

  it('returns 500 on transport.produce error', async () => {
    const pt = makePipeTransport({ produceError: new Error('router closed') });
    const handler = pipeProduce({ transportManager: makeTransportManager({ pipeTransport: pt }), roomManager: makeRoomManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({
      params: { transportId: 'pt-1' },
      body: { kind: 'video', rtpParameters: {} },
    }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'router closed');
  });
});

// ── nodes router ──────────────────────────────────────────────────────────────

function getRouteHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method]) {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  return null;
}

describe('GET /api/nodes (nodes router)', () => {
  it('GET / returns alive nodes from clusterAdapter', () => {
    const aliveNodes = [{ nodeId: 'n1', host: '10.0.0.1', port: 3001, load: 0 }];
    const deps = { clusterAdapter: { getAliveNodes: () => aliveNodes }, nodeId: 'n1' };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'get', '/');
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), aliveNodes);
  });

  it('GET / falls back to metricsManager.getAllSfuNodes when no clusterAdapter', () => {
    const nodes = [{ id: 'n1', nodeId: 'n1', host: '127.0.0.1', port: 3001 }];
    const deps = {
      metricsManager: { getAllSfuNodes: () => nodes },
      nodeId: 'n1',
    };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'get', '/');
    const res = makeRes();
    handler(makeReq(), res);
    const body = res._body();
    // Self node is already in list — no injection needed
    assert.ok(Array.isArray(body));
    assert.ok(body.some(n => (n.id || n.nodeId) === 'n1'));
  });

  it('GET / injects self when not present in node list', () => {
    const deps = {
      metricsManager: { getAllSfuNodes: () => [] },
      nodeId: 'self-node',
    };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'get', '/');
    const res = makeRes();
    handler(makeReq(), res);
    const body = res._body();
    assert.ok(body.some(n => n.nodeId === 'self-node' && n.self === true));
  });

  it('POST /register-sfu calls metricsManager.addSfuNode and returns success', () => {
    let addedNode = null;
    const deps = {
      metricsManager: {
        addSfuNode: (id, info) => { addedNode = { id, info }; },
        getAllSfuNodes: () => [],
      },
      nodeId: 'n1',
    };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'post', '/register-sfu');
    const res = makeRes();
    handler(makeReq({ body: { nodeId: 'sfu-2', port: 3002, capabilities: { codecs: [] } } }), res);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(res._body().nodeId, 'sfu-2');
    assert.strictEqual(addedNode.id, 'sfu-2');
    assert.strictEqual(addedNode.info.port, 3002);
  });

  it('POST /select returns best node from clusterAdapter', () => {
    const nodes = [
      { nodeId: 'n1', host: '10.0.0.1', port: 3001, load: 5 },
      { nodeId: 'n2', host: '10.0.0.2', port: 3002, load: 1 },
    ];
    const deps = { clusterAdapter: { getAliveNodes: () => nodes }, nodeId: 'n1' };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'post', '/select');
    const res = makeRes();
    handler(makeReq({ body: { excludeNodes: [] } }), res);
    assert.strictEqual(res._body().nodeId, 'n2'); // lowest load
  });

  it('POST /select returns 503 when no nodes available via clusterAdapter', () => {
    const deps = { clusterAdapter: { getAliveNodes: () => [] }, nodeId: 'n1' };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'post', '/select');
    const res = makeRes();
    handler(makeReq({ body: { excludeNodes: [] } }), res);
    assert.strictEqual(res._status(), 503);
  });

  it('POST /select falls back to metricsManager.selectBestSfuNode', () => {
    const selectedNode = { nodeId: 'n1', port: 3001, capabilities: [] };
    const deps = {
      metricsManager: { selectBestSfuNode: () => selectedNode, getAllSfuNodes: () => [] },
      nodeId: 'n1',
    };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'post', '/select');
    const res = makeRes();
    handler(makeReq({ body: {} }), res);
    assert.strictEqual(res._body().nodeId, 'n1');
  });

  it('POST /select returns 503 when metricsManager.selectBestSfuNode returns null', () => {
    const deps = {
      metricsManager: { selectBestSfuNode: () => null, getAllSfuNodes: () => [] },
      nodeId: 'n1',
    };
    const router = nodesRouter(deps);
    const handler = getRouteHandler(router, 'post', '/select');
    const res = makeRes();
    handler(makeReq({ body: {} }), res);
    assert.strictEqual(res._status(), 503);
  });
});
