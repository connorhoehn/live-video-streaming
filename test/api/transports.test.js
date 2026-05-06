/**
 * Unit tests for POST /api/transports/producer endpoint.
 *
 * The createProducerTransport endpoint is core WHIP infrastructure, creating
 * WebRTC transports for ingestion. Validates room/participant membership and
 * optionally tracks transports in room state.
 *
 * Used by WHIP clients during connection establishment. Critical path for
 * all live streaming ingestion.
 *
 * Validates:
 *   1. Successful transport creation (no room/participant)
 *   2. Successful creation with room+participant tracking
 *   3. 404 when room not found
 *   4. 404 when participant not in room
 *   5. Transport response shape (id, iceParameters, iceCandidates, dtlsParameters)
 *   6. roomManager.addTransportToParticipant called when roomId+participantId present
 *   7. Error handling (500 on transportManager failure)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const createProducerTransportHandler = require('../../src/api/transports/createProducerTransport');
const createConsumerTransportHandler = require('../../src/api/transports/createConsumerTransport');
const consumeHandler = require('../../src/api/transports/consume');
const produceHandler = require('../../src/api/transports/produce');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ roomId = null, participantId = null } = {}) {
  return {
    method: 'POST',
    body: {
      ...(roomId && { roomId }),
      ...(participantId && { participantId })
    }
  };
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { body = data; return res; },
    _getStatus: () => statusCode,
    _getBody: () => body
  };
  return res;
}

function makeTransportManager({ shouldFail = false, transportData = null } = {}) {
  const defaultTransportData = transportData || {
    id: 'transport-123',
    iceParameters: { usernameFragment: 'abc', password: 'xyz' },
    iceCandidates: [{ ip: '192.168.1.1', port: 5000, protocol: 'udp' }],
    dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'ABCD' }] }
  };

  return {
    createProducerTransport: async () => {
      if (shouldFail) {
        throw new Error('Transport creation failed');
      }
      return defaultTransportData;
    }
  };
}

function makeRoomManager({ rooms = {}, participants = {}, addTransportCalls = [] } = {}) {
  return {
    getRoom: (roomId) => rooms[roomId] || null,
    getParticipant: (roomId, participantId) => participants[`${roomId}:${participantId}`] || null,
    addTransportToParticipant: (roomId, participantId, transportId, type) => {
      addTransportCalls.push({ roomId, participantId, transportId, type });
    },
    _getAddTransportCalls: () => addTransportCalls
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('POST /api/transports/producer', () => {
  it('creates transport successfully without room/participant', async () => {
    const transportManager = makeTransportManager();
    const roomManager = makeRoomManager();
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    const body = res._getBody();
    assert.strictEqual(body.id, 'transport-123');
    assert.ok(body.iceParameters);
    assert.ok(body.iceCandidates);
    assert.ok(body.dtlsParameters);
    assert.strictEqual(roomManager._getAddTransportCalls().length, 0);
  });

  it('creates transport and tracks in room when roomId+participantId provided', async () => {
    const addTransportCalls = [];
    const transportManager = makeTransportManager();
    const roomManager = makeRoomManager({
      rooms: { 'room-1': { id: 'room-1' } },
      participants: { 'room-1:part-1': { id: 'part-1' } },
      addTransportCalls
    });
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq({ roomId: 'room-1', participantId: 'part-1' });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    const body = res._getBody();
    assert.strictEqual(body.id, 'transport-123');
    assert.strictEqual(addTransportCalls.length, 1);
    assert.deepStrictEqual(addTransportCalls[0], {
      roomId: 'room-1',
      participantId: 'part-1',
      transportId: 'transport-123',
      type: 'producer'
    });
  });

  it('returns 404 when room not found', async () => {
    const transportManager = makeTransportManager();
    const roomManager = makeRoomManager({ rooms: {} });
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq({ roomId: 'nonexistent-room', participantId: 'part-1' });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 404);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Room not found');
  });

  it('returns 404 when participant not found in room', async () => {
    const transportManager = makeTransportManager();
    const roomManager = makeRoomManager({
      rooms: { 'room-1': { id: 'room-1' } },
      participants: {}
    });
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq({ roomId: 'room-1', participantId: 'nonexistent-participant' });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 404);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Participant not found in room');
  });

  it('returns correct transport response shape', async () => {
    const customTransportData = {
      id: 'custom-transport-456',
      iceParameters: { usernameFragment: 'user123', password: 'pass456' },
      iceCandidates: [
        { ip: '10.0.0.1', port: 6000, protocol: 'udp', priority: 2130706431 },
        { ip: '192.168.1.10', port: 6001, protocol: 'tcp', priority: 1000 }
      ],
      dtlsParameters: {
        role: 'server',
        fingerprints: [
          { algorithm: 'sha-256', value: '1A:2B:3C:4D' },
          { algorithm: 'sha-384', value: '5E:6F:7G:8H' }
        ]
      }
    };

    const transportManager = makeTransportManager({ transportData: customTransportData });
    const roomManager = makeRoomManager();
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, {
      id: 'custom-transport-456',
      iceParameters: { usernameFragment: 'user123', password: 'pass456' },
      iceCandidates: [
        { ip: '10.0.0.1', port: 6000, protocol: 'udp', priority: 2130706431 },
        { ip: '192.168.1.10', port: 6001, protocol: 'tcp', priority: 1000 }
      ],
      dtlsParameters: {
        role: 'server',
        fingerprints: [
          { algorithm: 'sha-256', value: '1A:2B:3C:4D' },
          { algorithm: 'sha-384', value: '5E:6F:7G:8H' }
        ]
      }
    });
  });

  it('does not call addTransportToParticipant when only roomId provided (no participantId)', async () => {
    const addTransportCalls = [];
    const transportManager = makeTransportManager();
    const roomManager = makeRoomManager({
      rooms: { 'room-1': { id: 'room-1' } },
      addTransportCalls
    });
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq({ roomId: 'room-1' }); // No participantId
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(addTransportCalls.length, 0);
  });

  it('returns 500 on transportManager.createProducerTransport failure', async () => {
    const transportManager = makeTransportManager({ shouldFail: true });
    const roomManager = makeRoomManager();
    const dependencies = { transportManager, roomManager };
    const handler = createProducerTransportHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Transport creation failed');
  });
});

// ── POST /api/transports/connect tests ──────────────────────────────────────

const connectTransportHandler = require('../../src/api/transports/connectTransport');

function makeConnectReq({ transportId = 'transport-123', dtlsParameters = null } = {}) {
  return {
    method: 'POST',
    body: {
      transportId,
      ...(dtlsParameters !== null && { dtlsParameters })
    }
  };
}

function makeConnectTransportManager({ transports = {}, shouldFailConnect = false, connectCalls = [] } = {}) {
  return {
    getTransport: (transportId) => transports[transportId] || null,
    connectTransport: async (transportId, dtlsParameters) => {
      connectCalls.push({ transportId, dtlsParameters });
      if (shouldFailConnect) {
        throw new Error('DTLS handshake failed');
      }
    },
    _getConnectCalls: () => connectCalls
  };
}

describe('POST /api/transports/connect', () => {
  it('connects transport successfully', async () => {
    const connectCalls = [];
    const dtlsParams = {
      fingerprints: [
        { algorithm: 'sha-256', value: '1A:2B:3C:4D' }
      ],
      role: 'client'
    };
    const transportManager = makeConnectTransportManager({
      transports: { 'transport-123': { id: 'transport-123' } },
      connectCalls
    });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({ transportId: 'transport-123', dtlsParameters: dtlsParams });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    const body = res._getBody();
    assert.deepStrictEqual(body, { success: true });
    assert.strictEqual(connectCalls.length, 1);
    assert.deepStrictEqual(connectCalls[0], {
      transportId: 'transport-123',
      dtlsParameters: dtlsParams
    });
  });

  it('returns 400 when dtlsParameters missing', async () => {
    const transportManager = makeConnectTransportManager({
      transports: { 'transport-123': { id: 'transport-123' } }
    });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({ transportId: 'transport-123', dtlsParameters: undefined });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 400);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Invalid DTLS parameters');
  });

  it('returns 400 when dtlsParameters.fingerprints missing', async () => {
    const transportManager = makeConnectTransportManager({
      transports: { 'transport-123': { id: 'transport-123' } }
    });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({
      transportId: 'transport-123',
      dtlsParameters: { role: 'client' } // No fingerprints
    });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 400);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Invalid DTLS parameters');
  });

  it('returns 400 when dtlsParameters.fingerprints array is empty', async () => {
    const transportManager = makeConnectTransportManager({
      transports: { 'transport-123': { id: 'transport-123' } }
    });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({
      transportId: 'transport-123',
      dtlsParameters: { fingerprints: [], role: 'client' }
    });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 400);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Invalid DTLS parameters');
  });

  it('returns 404 when transport not found', async () => {
    const dtlsParams = {
      fingerprints: [{ algorithm: 'sha-256', value: '1A:2B:3C:4D' }],
      role: 'client'
    };
    const transportManager = makeConnectTransportManager({ transports: {} });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({ transportId: 'nonexistent-transport', dtlsParameters: dtlsParams });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 404);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Transport not found');
  });

  it('returns 500 on transportManager.connectTransport failure', async () => {
    const dtlsParams = {
      fingerprints: [{ algorithm: 'sha-256', value: '1A:2B:3C:4D' }],
      role: 'client'
    };
    const transportManager = makeConnectTransportManager({
      transports: { 'transport-123': { id: 'transport-123' } },
      shouldFailConnect: true
    });
    const dependencies = { transportManager };
    const handler = connectTransportHandler(dependencies);
    const req = makeConnectReq({ transportId: 'transport-123', dtlsParameters: dtlsParams });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'DTLS handshake failed');
  });
});

// ── POST /api/transports/consumer ────────────────────────────────────────────

function makeConsumerTransportManager({ shouldFail = false, transportData = null } = {}) {
  const data = transportData || {
    id: 'ctransport-1',
    iceParameters: { usernameFragment: 'u1', password: 'p1' },
    iceCandidates: [{ ip: '10.0.0.1', port: 5001, protocol: 'udp' }],
    dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AB' }] },
  };
  return {
    createConsumerTransport: async () => {
      if (shouldFail) throw new Error('consumer transport failed');
      return data;
    },
  };
}

describe('POST /api/transports/consumer (createConsumerTransport)', () => {
  it('creates transport and returns shape without room context', async () => {
    const deps = { transportManager: makeConsumerTransportManager(), roomManager: makeRoomManager() };
    const res = makeRes();
    await createConsumerTransportHandler(deps)({ method: 'POST', body: {} }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(res._getBody().id, 'ctransport-1');
    assert.ok(res._getBody().iceParameters);
    assert.ok(res._getBody().dtlsParameters);
  });

  it('tracks transport via addTransportToParticipant when roomId+participantId provided', async () => {
    const calls = [];
    const rm = makeRoomManager({
      rooms: { 'room-1': { id: 'room-1' } },
      participants: { 'room-1:p1': { id: 'p1' } },
      addTransportCalls: calls,
    });
    const deps = { transportManager: makeConsumerTransportManager(), roomManager: rm };
    const res = makeRes();
    await createConsumerTransportHandler(deps)({ method: 'POST', body: { roomId: 'room-1', participantId: 'p1' } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].transportId, 'ctransport-1');
    assert.strictEqual(calls[0].type, 'consumer');
  });

  it('returns 404 when room not found', async () => {
    const deps = { transportManager: makeConsumerTransportManager(), roomManager: makeRoomManager({ rooms: {} }) };
    const res = makeRes();
    await createConsumerTransportHandler(deps)({ method: 'POST', body: { roomId: 'no-room', participantId: 'p1' } }, res);
    assert.strictEqual(res._getStatus(), 404);
    assert.strictEqual(res._getBody().error, 'Room not found');
  });

  it('returns 404 when participant not in room', async () => {
    const deps = {
      transportManager: makeConsumerTransportManager(),
      roomManager: makeRoomManager({ rooms: { 'room-1': { id: 'room-1' } }, participants: {} }),
    };
    const res = makeRes();
    await createConsumerTransportHandler(deps)({ method: 'POST', body: { roomId: 'room-1', participantId: 'nobody' } }, res);
    assert.strictEqual(res._getStatus(), 404);
    assert.strictEqual(res._getBody().error, 'Participant not found in room');
  });

  it('returns 500 on createConsumerTransport failure', async () => {
    const deps = { transportManager: makeConsumerTransportManager({ shouldFail: true }), roomManager: makeRoomManager() };
    const res = makeRes();
    await createConsumerTransportHandler(deps)({ method: 'POST', body: {} }, res);
    assert.strictEqual(res._getStatus(), 500);
    assert.strictEqual(res._getBody().error, 'consumer transport failed');
  });
});

// ── POST /api/transports/consume ─────────────────────────────────────────────

function makeConsumeTransportManager({ producer = null, pipeConsumer = null, consumer = null, consumerError = null } = {}) {
  const defaultConsumer = consumer || { id: 'c-1', kind: 'video', rtpParameters: {}, type: 'simple', producerPaused: false };
  return {
    getProducerById: async (id) => (producer && producer.id === id ? producer : null),
    getPipeConsumerByOriginalProducerId: async () => pipeConsumer,
    createConsumer: async () => {
      if (consumerError) throw consumerError;
      return defaultConsumer;
    },
  };
}

function makeConsumeRouter({ canConsumeResult = true } = {}) {
  return { canConsume: () => canConsumeResult };
}

describe('POST /api/transports/consume (consume)', () => {
  it('returns 400 when producerId is missing', async () => {
    const deps = { transportManager: makeConsumeTransportManager(), router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 400);
    assert.ok(res._getBody().error.includes('Missing'));
  });

  it('returns 400 when rtpCapabilities is missing', async () => {
    const deps = { transportManager: makeConsumeTransportManager(), router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-1' } }, res);
    assert.strictEqual(res._getStatus(), 400);
  });

  it('returns 404 when producer not found locally and no pipe consumer', async () => {
    const deps = { transportManager: makeConsumeTransportManager({ producer: null, pipeConsumer: null }), router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-1', rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 404);
    assert.ok(res._getBody().error.includes('not found'));
  });

  it('returns 400 when canConsume returns false', async () => {
    const producer = { id: 'p-1', kind: 'video' };
    const deps = { transportManager: makeConsumeTransportManager({ producer }), router: makeConsumeRouter({ canConsumeResult: false }), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-1', rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 400);
    assert.ok(res._getBody().error.includes('Cannot consume'));
  });

  it('returns 200 with consumer shape on success', async () => {
    const producer = { id: 'p-1', kind: 'video' };
    const consumer = { id: 'c-1', kind: 'video', rtpParameters: { codecs: [] }, type: 'simple', producerPaused: false };
    const deps = { transportManager: makeConsumeTransportManager({ producer, consumer }), router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { transportId: 't-1', producerId: 'p-1', rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(res._getBody().id, 'c-1');
    assert.strictEqual(res._getBody().producerId, 'p-1');
    assert.strictEqual(res._getBody().kind, 'video');
  });

  it('resolves via pipe consumer when direct producer not found', async () => {
    const mirroredProducer = { id: 'p-mirrored', kind: 'video' };
    const consumer = { id: 'c-2', kind: 'video', rtpParameters: {}, type: 'simple', producerPaused: false };
    const tm = {
      getProducerById: async (id) => (id === 'p-mirrored' ? mirroredProducer : null),
      getPipeConsumerByOriginalProducerId: async () => ({ producerId: 'p-mirrored' }),
      createConsumer: async () => consumer,
    };
    const deps = { transportManager: tm, router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-original', rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(res._getBody().producerId, 'p-mirrored');
  });

  it('calls addConsumerToParticipant when room+participant provided', async () => {
    const producer = { id: 'p-1', kind: 'video' };
    const consumer = { id: 'c-1', kind: 'video', rtpParameters: {}, type: 'simple', producerPaused: false };
    let addCall = null;
    const rm = {
      getRoom: (id) => (id === 'room-1' ? { id: 'room-1' } : null),
      addConsumerToParticipant: async (roomId, participantId, consumerId, info) => { addCall = { roomId, participantId, consumerId }; },
    };
    const deps = { transportManager: makeConsumeTransportManager({ producer, consumer }), router: makeConsumeRouter(), roomManager: rm };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-1', rtpCapabilities: { codecs: [] }, roomId: 'room-1', participantId: 'u1' } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.ok(addCall, 'addConsumerToParticipant should be called');
    assert.strictEqual(addCall.consumerId, 'c-1');
  });

  it('returns 500 on createConsumer error', async () => {
    const producer = { id: 'p-1', kind: 'video' };
    const deps = { transportManager: makeConsumeTransportManager({ producer, consumerError: new Error('codec mismatch') }), router: makeConsumeRouter(), roomManager: makeRoomManager() };
    const res = makeRes();
    await consumeHandler(deps)({ body: { producerId: 'p-1', rtpCapabilities: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 500);
    assert.strictEqual(res._getBody().error, 'codec mismatch');
  });
});

// ── POST /api/transports/produce ─────────────────────────────────────────────

function makeProduceTransportManager({ producer = null, createError = null } = {}) {
  const defaultProducer = producer || { id: 'producer-1', rtpParameters: { codecs: [] } };
  return {
    createProducer: async () => { if (createError) throw createError; return defaultProducer; },
    pipeTransports: new Map(),
    getProducer: () => null,
  };
}

describe('POST /api/transports/produce (produce)', () => {
  const noMesh = { meshCoordinator: null, clusterAdapter: null, redisMesh: null };

  it('returns 400 when kind is missing', async () => {
    const deps = { ...noMesh, transportManager: makeProduceTransportManager(), roomManager: { getRoom: () => null } };
    const res = makeRes();
    await produceHandler(deps)({ body: { rtpParameters: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 400);
    assert.ok(res._getBody().error.includes('Missing'));
  });

  it('returns 400 when rtpParameters is missing', async () => {
    const deps = { ...noMesh, transportManager: makeProduceTransportManager(), roomManager: { getRoom: () => null } };
    const res = makeRes();
    await produceHandler(deps)({ body: { kind: 'video' } }, res);
    assert.strictEqual(res._getStatus(), 400);
  });

  it('returns 200 with producer id when no room context', async () => {
    const deps = { ...noMesh, transportManager: makeProduceTransportManager(), roomManager: { getRoom: () => null } };
    const res = makeRes();
    await produceHandler(deps)({ body: { transportId: 't-1', kind: 'video', rtpParameters: { codecs: [] } } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(res._getBody().id, 'producer-1');
  });

  it('calls addProducerToParticipant when room+participant found', async () => {
    let addCall = null;
    const rm = {
      getRoom: (id) => (id === 'room-1' ? { id: 'room-1' } : null),
      addProducerToParticipant: async (roomId, participantId, producerId) => { addCall = { roomId, participantId, producerId }; },
    };
    const deps = { ...noMesh, transportManager: makeProduceTransportManager(), roomManager: rm };
    const res = makeRes();
    await produceHandler(deps)({ body: { transportId: 't-1', kind: 'video', rtpParameters: {}, roomId: 'room-1', participantId: 'u1' } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.ok(addCall, 'addProducerToParticipant should be called');
    assert.strictEqual(addCall.producerId, 'producer-1');
  });

  it('returns 200 without room registration when room not found', async () => {
    let addCalled = false;
    const rm = { getRoom: () => null, addProducerToParticipant: async () => { addCalled = true; } };
    const deps = { ...noMesh, transportManager: makeProduceTransportManager(), roomManager: rm };
    const res = makeRes();
    await produceHandler(deps)({ body: { kind: 'audio', rtpParameters: {}, roomId: 'no-room', participantId: 'u1' } }, res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(addCalled, false);
  });

  it('returns 500 on createProducer error', async () => {
    const deps = { ...noMesh, transportManager: makeProduceTransportManager({ createError: new Error('worker crashed') }), roomManager: { getRoom: () => null } };
    const res = makeRes();
    await produceHandler(deps)({ body: { kind: 'video', rtpParameters: {} } }, res);
    assert.strictEqual(res._getStatus(), 500);
    assert.strictEqual(res._getBody().error, 'worker crashed');
  });
});
