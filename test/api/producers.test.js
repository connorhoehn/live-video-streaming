/**
 * Unit tests for GET /api/producers endpoint.
 *
 * The producers endpoint lists all local (non-piped) producers across all
 * rooms. Used by operators for monitoring active publishers and debugging
 * producer inventory across the SFU cluster.
 *
 * Validates:
 *   1. Empty producer list when no rooms exist
 *   2. Single room with local producers
 *   3. Excludes piped producers (isPiped: true)
 *   4. Includes correct producer metadata (id, kind, participantId, roomId, etc.)
 *   5. Handles Map-based room.participants correctly
 *   6. Multiple rooms with mixed local/piped producers
 *   7. Error handling (500 on getAllRooms failure)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const producersHandler = require('../../src/api/producers');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq() {
  return { method: 'GET', params: {}, query: {} };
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

function makeProducer({ id, kind = 'video', isPiped = false } = {}) {
  return { id, kind, isPiped };
}

function makeParticipant({ id, producers = [] } = {}) {
  const producerMap = new Map();
  producers.forEach(p => producerMap.set(p.id, p));
  return { id, producers: producerMap };
}

function makeRoom({ id, participants = [] } = {}) {
  const participantMap = new Map();
  participants.forEach(p => participantMap.set(p.id, p));
  return { id, participants: participantMap };
}

function makeRoomManager({ rooms = [] } = {}) {
  const roomMap = {};
  rooms.forEach(r => roomMap[r.id] = r);
  return {
    getAllRooms: () => roomMap
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('/api/producers', () => {
  it('returns empty array when no rooms exist', async () => {
    const dependencies = {
      roomManager: makeRoomManager({ rooms: [] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, []);
    assert.strictEqual(res._getStatus(), 200);
  });

  it('returns producers from single room with one participant', async () => {
    const producer1 = makeProducer({ id: 'prod-1', kind: 'video', isPiped: false });
    const producer2 = makeProducer({ id: 'prod-2', kind: 'audio', isPiped: false });
    const participant = makeParticipant({ id: 'part-1', producers: [producer1, producer2] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 2);
    assert.deepStrictEqual(body[0], {
      id: 'prod-1',
      kind: 'video',
      participantId: 'part-1',
      roomId: 'room-1',
      streamId: 'room-1_part-1',
      streamName: "part-1's stream",
      originalProducerId: 'prod-1',
      nodeId: 'node-1'
    });
    assert.deepStrictEqual(body[1], {
      id: 'prod-2',
      kind: 'audio',
      participantId: 'part-1',
      roomId: 'room-1',
      streamId: 'room-1_part-1',
      streamName: "part-1's stream",
      originalProducerId: 'prod-2',
      nodeId: 'node-1'
    });
  });

  it('excludes piped producers (isPiped: true)', async () => {
    const localProducer = makeProducer({ id: 'prod-local', kind: 'video', isPiped: false });
    const pipedProducer = makeProducer({ id: 'prod-piped', kind: 'video', isPiped: true });
    const participant = makeParticipant({ id: 'part-1', producers: [localProducer, pipedProducer] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].id, 'prod-local');
    assert.strictEqual(body[0].kind, 'video');
  });

  it('handles multiple rooms with multiple participants', async () => {
    const prod1 = makeProducer({ id: 'prod-1', kind: 'video', isPiped: false });
    const prod2 = makeProducer({ id: 'prod-2', kind: 'audio', isPiped: false });
    const prod3 = makeProducer({ id: 'prod-3', kind: 'video', isPiped: false });

    const part1 = makeParticipant({ id: 'part-1', producers: [prod1] });
    const part2 = makeParticipant({ id: 'part-2', producers: [prod2] });
    const part3 = makeParticipant({ id: 'part-3', producers: [prod3] });

    const room1 = makeRoom({ id: 'room-1', participants: [part1, part2] });
    const room2 = makeRoom({ id: 'room-2', participants: [part3] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room1, room2] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 3);

    // Verify each producer has correct roomId and participantId
    const room1Producers = body.filter(p => p.roomId === 'room-1');
    const room2Producers = body.filter(p => p.roomId === 'room-2');
    assert.strictEqual(room1Producers.length, 2);
    assert.strictEqual(room2Producers.length, 1);

    assert.strictEqual(room2Producers[0].participantId, 'part-3');
    assert.strictEqual(room2Producers[0].streamId, 'room-2_part-3');
  });

  it('handles room with empty participants Map', async () => {
    const room = makeRoom({ id: 'room-1', participants: [] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, []);
    assert.strictEqual(res._getStatus(), 200);
  });

  it('handles participant with empty producers Map', async () => {
    const participant = makeParticipant({ id: 'part-1', producers: [] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, []);
    assert.strictEqual(res._getStatus(), 200);
  });

  it('returns 500 when getAllRooms throws', async () => {
    const dependencies = {
      roomManager: {
        getAllRooms: () => { throw new Error('room manager failure'); }
      },
      nodeId: 'node-1'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'room manager failure');
  });

  it('includes all required producer metadata fields', async () => {
    const producer = makeProducer({ id: 'prod-1', kind: 'video', isPiped: false });
    const participant = makeParticipant({ id: 'part-1', producers: [producer] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'test-node-42'
    };
    const handler = producersHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);

    const producer_response = body[0];
    assert.strictEqual(typeof producer_response.id, 'string');
    assert.strictEqual(typeof producer_response.kind, 'string');
    assert.strictEqual(typeof producer_response.participantId, 'string');
    assert.strictEqual(typeof producer_response.roomId, 'string');
    assert.strictEqual(typeof producer_response.streamId, 'string');
    assert.strictEqual(typeof producer_response.streamName, 'string');
    assert.strictEqual(typeof producer_response.originalProducerId, 'string');
    assert.strictEqual(typeof producer_response.nodeId, 'string');
    assert.strictEqual(producer_response.nodeId, 'test-node-42');
  });
});
