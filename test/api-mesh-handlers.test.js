'use strict';

/**
 * Unit tests for mesh pipe API handlers (hub#1908)
 *
 * Covers four Express handler factories in src/api/mesh/ that manage
 * cross-pod mediasoup pipe transport coordination. All deps are mocked —
 * no Redis, mediasoup, or cluster required.
 *
 * Validates:
 *   list   (GET /api/mesh/pipe/producers):
 *     - Returns {} when meshPipeManager absent
 *     - Returns {} on empty pipedProducers
 *     - Serializes populated pipedProducers entries
 *   reset  (POST /api/mesh/pipe/reset):
 *     - Returns 400 when sourceNodeId missing
 *     - Calls evictPipe and returns 200 on valid request
 *     - Returns 200 without meshPipeManager (noop)
 *     - Returns 500 on evictPipe error
 *   handshake (POST /api/mesh/pipe/handshake):
 *     - Returns 400 when sourceNodeId, ip, or port missing
 *     - Returns 200 with handleHandshake result on success
 *     - Returns 500 on handleHandshake error
 *   produce (POST /api/mesh/pipe/produce):
 *     - Returns 400 when required fields missing
 *     - Returns 200 and wires participant into room on success
 *     - Creates room when roomManager has no existing room
 *     - Returns 500 on handleRemoteProduce error
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const listHandler = require('../src/api/mesh/list');
const resetHandler = require('../src/api/mesh/reset');
const handshakeHandler = require('../src/api/mesh/handshake');
const produceHandler = require('../src/api/mesh/produce');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ body = {}, params = {} } = {}) {
  return { body, params };
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(data) { body = data; return this; },
    _status: () => statusCode,
    _body:   () => body,
  };
  return res;
}

function makeMeshPipeManager({ pipedProducers = new Map(), evictError = null, handshakeResult = {}, handleRemoteProduceResult = null, handleRemoteProduceError = null } = {}) {
  return {
    pipedProducers,
    evictPipe(sourceNodeId, reason) {
      if (evictError) throw evictError;
    },
    async handleHandshake(args) {
      if (handshakeResult instanceof Error) throw handshakeResult;
      return handshakeResult;
    },
    async handleRemoteProduce(args) {
      if (handleRemoteProduceError) throw handleRemoteProduceError;
      return handleRemoteProduceResult || { id: args.id, kind: args.kind };
    },
  };
}

function makeRoomManager(rooms = []) {
  const map = new Map();
  for (const r of rooms) map.set(r.id, r);
  return {
    getRoom: (roomId) => map.get(roomId) || null,
    createRoom: async ({ roomId }) => {
      const room = { id: roomId, participants: new Map() };
      map.set(roomId, room);
      return room;
    },
  };
}

// ── list ─────────────────────────────────────────────────────────────────────

describe('GET /api/mesh/pipe/producers (list)', () => {
  it('returns {} when meshPipeManager is absent', () => {
    const handler = listHandler({ meshPipeManager: null });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), {});
  });

  it('returns {} when pipedProducers is empty', () => {
    const handler = listHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), {});
  });

  it('serializes populated pipedProducers entries', () => {
    const info1 = { sourceNodeId: 'node-a', originalProducerId: 'p1', kind: 'video', roomId: 'room-1', participantId: 'u1' };
    const info2 = { sourceNodeId: 'node-b', originalProducerId: 'p2', kind: 'audio', roomId: 'room-1', participantId: 'u2' };
    const piped = new Map([['local-p1', info1], ['local-p2', info2]]);
    const handler = listHandler({ meshPipeManager: makeMeshPipeManager({ pipedProducers: piped }) });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), { 'local-p1': info1, 'local-p2': info2 });
  });
});

// ── reset ─────────────────────────────────────────────────────────────────────

describe('POST /api/mesh/pipe/reset (reset)', () => {
  it('returns 400 when sourceNodeId is missing', () => {
    const handler = resetHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    handler(makeReq({ body: {} }), res);
    assert.strictEqual(res._status(), 400);
    assert.ok(res._body().error);
  });

  it('calls evictPipe and returns 200 on valid request', () => {
    let evicted = null;
    const mgr = makeMeshPipeManager();
    mgr.evictPipe = (nodeId, reason) => { evicted = { nodeId, reason }; };
    const handler = resetHandler({ meshPipeManager: mgr });
    const res = makeRes();
    handler(makeReq({ body: { sourceNodeId: 'node-x' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.deepStrictEqual(res._body(), { ok: true });
    assert.strictEqual(evicted.nodeId, 'node-x');
    assert.ok(evicted.reason.includes('node-x'));
  });

  it('returns 200 (noop) when meshPipeManager is absent', () => {
    const handler = resetHandler({ meshPipeManager: null });
    const res = makeRes();
    handler(makeReq({ body: { sourceNodeId: 'node-x' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.deepStrictEqual(res._body(), { ok: true });
  });

  it('returns 500 when evictPipe throws', () => {
    const mgr = makeMeshPipeManager({ evictError: new Error('evict failed') });
    const handler = resetHandler({ meshPipeManager: mgr });
    const res = makeRes();
    handler(makeReq({ body: { sourceNodeId: 'node-x' } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'evict failed');
  });
});

// ── handshake ─────────────────────────────────────────────────────────────────

describe('POST /api/mesh/pipe/handshake (handshake)', () => {
  it('returns 400 when sourceNodeId is missing', async () => {
    const handler = handshakeHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { ip: '1.2.3.4', port: 5000 } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 400 when ip is missing', async () => {
    const handler = handshakeHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', port: 5000 } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 400 when port is missing', async () => {
    const handler = handshakeHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', ip: '1.2.3.4' } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 200 with handleHandshake result on success', async () => {
    const result = { dtlsParameters: { role: 'server' } };
    const handler = handshakeHandler({ meshPipeManager: makeMeshPipeManager({ handshakeResult: result }) });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', ip: '1.2.3.4', port: 5000, srtpParameters: null } }), res);
    assert.strictEqual(res._status(), 200);
    assert.deepStrictEqual(res._body(), result);
  });

  it('returns 500 when handleHandshake throws', async () => {
    const mgr = makeMeshPipeManager({ handshakeResult: new Error('transport error') });
    mgr.handleHandshake = async () => { throw new Error('transport error'); };
    const handler = handshakeHandler({ meshPipeManager: mgr });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', ip: '1.2.3.4', port: 5000 } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'transport error');
  });
});

// ── produce ───────────────────────────────────────────────────────────────────

describe('POST /api/mesh/pipe/produce (remote produce)', () => {
  const validBody = {
    sourceNodeId: 'node-a',
    originalProducerId: 'orig-p1',
    id: 'local-p1',
    kind: 'video',
    rtpParameters: { codecs: [] },
    paused: false,
    roomId: null,
    participantId: null,
  };

  it('returns 400 when sourceNodeId is missing', async () => {
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { id: 'p1', kind: 'video', rtpParameters: {} } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 400 when id is missing', async () => {
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', kind: 'video', rtpParameters: {} } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 400 when kind is missing', async () => {
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', id: 'p1', rtpParameters: {} } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 400 when rtpParameters is missing', async () => {
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { sourceNodeId: 'node-a', id: 'p1', kind: 'video' } }), res);
    assert.strictEqual(res._status(), 400);
  });

  it('returns 200 with result and no optional deps', async () => {
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager() });
    const res = makeRes();
    await handler(makeReq({ body: { ...validBody } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().id, 'local-p1');
    assert.strictEqual(res._body().kind, 'video');
  });

  it('wires participant into existing room when roomManager present', async () => {
    const participants = new Map();
    const room = { id: 'room-1', participants };
    const roomManager = makeRoomManager([room]);
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager(), roomManager });
    const res = makeRes();
    await handler(makeReq({ body: { ...validBody, roomId: 'room-1', participantId: 'u1' } }), res);
    assert.strictEqual(res._status(), 200);
    assert.ok(participants.has('u1'), 'participant should be added to room');
    assert.ok(participants.get('u1').producers.has('local-p1'), 'producer should be registered');
  });

  it('creates room when roomManager has no existing room', async () => {
    const roomManager = makeRoomManager([]);
    const handler = produceHandler({ meshPipeManager: makeMeshPipeManager(), roomManager });
    const res = makeRes();
    await handler(makeReq({ body: { ...validBody, roomId: 'new-room', participantId: 'u2' } }), res);
    assert.strictEqual(res._status(), 200);
    const room = roomManager.getRoom('new-room');
    assert.ok(room, 'room should be auto-created');
    assert.ok(room.participants.has('u2'));
  });

  it('returns 500 when handleRemoteProduce throws', async () => {
    const mgr = makeMeshPipeManager({ handleRemoteProduceError: new Error('router closed') });
    const handler = produceHandler({ meshPipeManager: mgr });
    const res = makeRes();
    await handler(makeReq({ body: { ...validBody } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'router closed');
  });
});
