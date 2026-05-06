'use strict';

/**
 * Unit tests for pipe-transport API handlers (hub#1913)
 *
 * Covers four Express handler factories in src/api/pipe-transports/ that
 * manage cross-pod mediasoup pipe transports. All deps are mocked — no
 * Redis, mediasoup, or cluster required.
 *
 * Also covers a bug fix: create.js, connect.js, and produce.js were missing
 * `const log = require('../../log')...` causing a ReferenceError in the
 * success path (previously untestable without fixing the import).
 *
 * Validates:
 *   create  (POST pipe transport):
 *     - Returns 404 when router not found
 *     - Returns 200 with transport info on success
 *     - Returns 500 on transportManager error
 *   connect (POST connect pipe transport):
 *     - Returns 404 when transport not found
 *     - Returns 200 on successful connect
 *     - Returns 500 on connectPipeTransport error
 *   produce (POST pipe produce):
 *     - Returns 400 when producerId missing
 *     - Returns 404 when producer not found
 *     - Returns 404 when pipe transport not found
 *     - Returns 200 with pipe producer id on success
 *     - Returns 500 on createPipeProducer error
 *   cleanup (POST pipe cleanup):
 *     - Returns 400 when required fields missing
 *     - Returns 200 and removes piped producer from room
 *     - Returns 200 and removes participant when no producers remain
 *     - Returns 200 when room not found (noop)
 *     - Returns 500 on error
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const createHandler  = require('../src/api/pipe-transports/create');
const connectHandler = require('../src/api/pipe-transports/connect');
const produceHandler = require('../src/api/pipe-transports/produce');
const cleanupHandler = require('../src/api/pipe-transports/cleanup');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ body = {}, params = {} } = {}) {
  return { body, params };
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

function makeRouterManager({ router = null, defaultRouter = null } = {}) {
  return {
    getRouter: (id) => router,
    getDefaultRouter: () => defaultRouter,
  };
}

function makeTransportManager({ pipeTransportInfo = null, pipeTransport = null, producer = null, pipeProducer = null, createError = null, connectError = null, produceError = null } = {}) {
  const piped = new Map();
  return {
    pipeTransports: piped,
    createPipeTransport: async () => {
      if (createError) throw createError;
      return pipeTransportInfo || { id: 'pt-1', ip: '127.0.0.1', port: 40000, srtpParameters: null };
    },
    getPipeTransport: (id) => pipeTransport,
    connectPipeTransport: async (id, opts) => {
      if (connectError) throw connectError;
    },
    getProducerById: (id) => producer,
    createPipeProducer: async (transportId, opts) => {
      if (produceError) throw produceError;
      return pipeProducer || { id: 'pp-1' };
    },
  };
}

function makeRoomManager({ room = null, leaveError = null } = {}) {
  let currentRoom = room;
  return {
    getRoom: (roomId) => currentRoom,
    removeProducer: (roomId, participantId, producerId) => {
      if (currentRoom && currentRoom.participants[participantId]) {
        if (currentRoom.participants[participantId].producers instanceof Map) {
          currentRoom.participants[participantId].producers.delete(producerId);
        } else {
          delete currentRoom.participants[participantId].producers[producerId];
        }
      }
    },
    leaveRoom: async (participantId) => {
      if (leaveError) throw leaveError;
    },
  };
}

// ── create ────────────────────────────────────────────────────────────────────

describe('POST /pipe-transports (create)', () => {
  it('returns 404 when router not found', async () => {
    const handler = createHandler(makeTransportManager(), makeRouterManager());
    const res = makeRes();
    await handler(makeReq({ body: { routerId: 'nonexistent' } }), res);
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error.includes('Router not found'));
  });

  it('returns 200 with transport info on success (default router)', async () => {
    const router = { id: 'router-1' };
    const tm = makeTransportManager({
      pipeTransportInfo: { id: 'pt-1', ip: '10.0.0.1', port: 50000, srtpParameters: { key: 'abc' } },
    });
    const handler = createHandler(tm, makeRouterManager({ defaultRouter: router }));
    const res = makeRes();
    await handler(makeReq({ body: {} }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().id, 'pt-1');
    assert.strictEqual(res._body().ip, '10.0.0.1');
    assert.strictEqual(res._body().port, 50000);
    assert.deepStrictEqual(res._body().srtpParameters, { key: 'abc' });
  });

  it('returns 500 on createPipeTransport error', async () => {
    const router = { id: 'router-1' };
    const tm = makeTransportManager({ createError: new Error('mediasoup crash') });
    const handler = createHandler(tm, makeRouterManager({ defaultRouter: router }));
    const res = makeRes();
    await handler(makeReq({ body: {} }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'mediasoup crash');
  });
});

// ── connect ───────────────────────────────────────────────────────────────────

describe('POST /pipe-transports/:id/connect (connect)', () => {
  it('returns 404 when pipe transport not found', async () => {
    const handler = connectHandler(makeTransportManager({ pipeTransport: null }));
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-x' }, body: { ip: '1.2.3.4', port: 5000 } }), res);
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error.includes('pt-x'));
  });

  it('returns 200 on successful connect', async () => {
    const pt = { id: 'pt-1', connect: async () => {} };
    const handler = connectHandler(makeTransportManager({ pipeTransport: pt }));
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { ip: '10.0.0.1', port: 50001, srtpParameters: null } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
  });

  it('returns 500 on connectPipeTransport error', async () => {
    const pt = { id: 'pt-1' };
    const handler = connectHandler(makeTransportManager({ pipeTransport: pt, connectError: new Error('DTLS failed') }));
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { ip: '10.0.0.1', port: 50001 } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'DTLS failed');
  });
});

// ── produce ───────────────────────────────────────────────────────────────────

describe('POST /pipe-transports/:id/produce (produce)', () => {
  it('returns 400 when producerId is missing', async () => {
    const handler = produceHandler(makeTransportManager());
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: {} }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 404 when producer not found', async () => {
    const handler = produceHandler(makeTransportManager({ producer: null }));
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { producerId: 'p-x' } }), res);
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error.includes('p-x'));
  });

  it('returns 404 when pipe transport not found', async () => {
    const tm = makeTransportManager({ producer: { id: 'p-1' }, pipeTransport: null });
    const handler = produceHandler(tm);
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-x' }, body: { producerId: 'p-1' } }), res);
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error.includes('pt-x'));
  });

  it('returns 200 with pipe producer id on success', async () => {
    const tm = makeTransportManager({
      producer: { id: 'p-1', kind: 'video', rtpParameters: {} },
      pipeTransport: { id: 'pt-1' },
      pipeProducer: { id: 'pp-1' },
    });
    const handler = produceHandler(tm);
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { producerId: 'p-1' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().id, 'pp-1');
  });

  it('returns 500 on createPipeProducer error', async () => {
    const tm = makeTransportManager({
      producer: { id: 'p-1' },
      pipeTransport: { id: 'pt-1' },
      produceError: new Error('router closed'),
    });
    const handler = produceHandler(tm);
    const res = makeRes();
    await handler(makeReq({ params: { transportId: 'pt-1' }, body: { producerId: 'p-1' } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'router closed');
  });
});

// ── cleanup ───────────────────────────────────────────────────────────────────

describe('POST /pipe-transports/cleanup (cleanup)', () => {
  it('returns 400 when required fields missing', async () => {
    const handler = cleanupHandler({ roomManager: makeRoomManager(), transportManager: makeTransportManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ body: { originalProducerId: 'op-1' } }), res);
    assert.strictEqual(res._status(), 400);
    assert.ok(res._body().error.includes('Missing required'));
  });

  it('returns 200 and removes piped producer from room', async () => {
    const producers = new Map([['pp-1', { originalProducerId: 'op-1' }]]);
    const room = {
      id: 'room-1',
      participants: {
        'u1': { producers, metadata: { isPiped: false } },
      },
    };
    const rm = makeRoomManager({ room });
    const handler = cleanupHandler({ roomManager: rm, transportManager: makeTransportManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ body: { originalProducerId: 'op-1', participantId: 'u1', roomId: 'room-1' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(res._body().producerClosed, true);
  });

  it('returns 200 and removes participant when no producers remain', async () => {
    let leaveCalled = false;
    const producers = new Map([['pp-1', { originalProducerId: 'op-1' }]]);
    const room = {
      id: 'room-1',
      participants: {
        'u1': { producers, metadata: { isPiped: true } },
      },
    };
    const rm = makeRoomManager({ room });
    rm.leaveRoom = async (participantId) => { leaveCalled = true; };
    const handler = cleanupHandler({ roomManager: rm, transportManager: makeTransportManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ body: { originalProducerId: 'op-1', participantId: 'u1', roomId: 'room-1' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().participantRemoved, true);
    assert.ok(leaveCalled, 'leaveRoom should be called when no producers remain');
  });

  it('returns 200 noop when room not found', async () => {
    const handler = cleanupHandler({ roomManager: makeRoomManager({ room: null }), transportManager: makeTransportManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ body: { originalProducerId: 'op-1', participantId: 'u1', roomId: 'missing' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().producerClosed, false);
  });

  it('returns 500 on unexpected error', async () => {
    const brokenRm = {
      getRoom: () => { throw new Error('DB exploded'); },
    };
    const handler = cleanupHandler({ roomManager: brokenRm, transportManager: makeTransportManager(), nodeId: 'n1' });
    const res = makeRes();
    await handler(makeReq({ body: { originalProducerId: 'op-1', participantId: 'u1', roomId: 'r1' } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'DB exploded');
  });
});
