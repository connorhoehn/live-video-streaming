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
