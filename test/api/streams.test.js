/**
 * Unit tests for GET /api/streams endpoint.
 *
 * The streams endpoint aggregates stream information from two sources:
 *   1. streamManager.getAllStreams() - dedicated stream tracking
 *   2. roomManager.getAllRooms() - derives streams from room participants
 *
 * Used by operators for monitoring active streams and debugging stream inventory
 * across the SFU cluster. Handles deduplication when both sources exist.
 *
 * Validates:
 *   1. streamManager-only path (no roomManager)
 *   2. roomManager-only path (no streamManager)
 *   3. Merge + deduplication (both sources, streamManager wins)
 *   4. Map vs Object participants iteration
 *   5. Producer kind extraction (audio/video IDs)
 *   6. Empty state (no streams, no rooms)
 *   7. Error handling (500 on exception)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const getStreamsHandler = require('../../src/api/streams/getStreams');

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

function makeStream({ id, name, roomId, participantId, audioProducerId = null, videoProducerId = null, active = true, createdAt = '2026-05-05T20:00:00.000Z' } = {}) {
  const producers = new Map();
  if (audioProducerId) producers.set('audio', { id: audioProducerId });
  if (videoProducerId) producers.set('video', { id: videoProducerId });

  return {
    id,
    name,
    roomId,
    participantId,
    producers,
    active,
    createdAt
  };
}

function makeStreamManager({ streams = [] } = {}) {
  const streamMap = new Map();
  streams.forEach(s => streamMap.set(s.id, s));

  return {
    getAllStreams: () => streamMap
  };
}

function makeProducer({ id, kind = 'video' } = {}) {
  return { id, kind };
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

describe('GET /api/streams', () => {
  it('returns empty array when no streamManager and no roomManager', async () => {
    const dependencies = {
      streamManager: null,
      roomManager: null,
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, []);
    assert.strictEqual(res._getStatus(), 200);
  });

  it('returns streams from streamManager only', async () => {
    const stream1 = makeStream({
      id: 'stream-1',
      name: 'Stream One',
      roomId: 'room-1',
      participantId: 'part-1',
      audioProducerId: 'audio-prod-1',
      videoProducerId: 'video-prod-1'
    });
    const stream2 = makeStream({
      id: 'stream-2',
      name: 'Stream Two',
      roomId: 'room-2',
      participantId: 'part-2',
      audioProducerId: 'audio-prod-2',
      videoProducerId: null
    });

    const dependencies = {
      streamManager: makeStreamManager({ streams: [stream1, stream2] }),
      roomManager: null,
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 2);
    assert.deepStrictEqual(body[0], {
      id: 'stream-1',
      name: 'Stream One',
      roomId: 'room-1',
      participantId: 'part-1',
      hasAudio: true,
      hasVideo: true,
      audioProducerId: 'audio-prod-1',
      videoProducerId: 'video-prod-1',
      active: true,
      createdAt: '2026-05-05T20:00:00.000Z',
      nodeId: 'node-1'
    });
    assert.deepStrictEqual(body[1], {
      id: 'stream-2',
      name: 'Stream Two',
      roomId: 'room-2',
      participantId: 'part-2',
      hasAudio: true,
      hasVideo: false,
      audioProducerId: 'audio-prod-2',
      videoProducerId: undefined,
      active: true,
      createdAt: '2026-05-05T20:00:00.000Z',
      nodeId: 'node-1'
    });
  });

  it('returns streams from roomManager only (derives from participants)', async () => {
    const audioProducer = makeProducer({ id: 'audio-prod-1', kind: 'audio' });
    const videoProducer = makeProducer({ id: 'video-prod-1', kind: 'video' });
    const participant = makeParticipant({ id: 'part-1', producers: [audioProducer, videoProducer] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    const dependencies = {
      streamManager: null,
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].id, 'room-1_part-1');
    assert.strictEqual(body[0].name, "part-1's stream");
    assert.strictEqual(body[0].roomId, 'room-1');
    assert.strictEqual(body[0].participantId, 'part-1');
    assert.strictEqual(body[0].hasAudio, true);
    assert.strictEqual(body[0].hasVideo, true);
    assert.strictEqual(body[0].audioProducerId, 'audio-prod-1');
    assert.strictEqual(body[0].videoProducerId, 'video-prod-1');
    assert.strictEqual(body[0].active, true);
    assert.strictEqual(body[0].nodeId, 'node-1');
    assert.ok(body[0].producers);
    assert.strictEqual(body[0].producers.length, 2);
  });

  it('merges streamManager and roomManager, deduplicates by participantId+roomId', async () => {
    // Stream from streamManager
    const stream1 = makeStream({
      id: 'stream-1',
      name: 'Existing Stream',
      roomId: 'room-1',
      participantId: 'part-1',
      audioProducerId: 'audio-prod-1',
      videoProducerId: 'video-prod-1'
    });

    // Same participant in roomManager - should be deduplicated
    const audioProducer = makeProducer({ id: 'audio-prod-1', kind: 'audio' });
    const videoProducer = makeProducer({ id: 'video-prod-1', kind: 'video' });
    const participant1 = makeParticipant({ id: 'part-1', producers: [audioProducer, videoProducer] });

    // Different participant - should be included
    const audioProducer2 = makeProducer({ id: 'audio-prod-2', kind: 'audio' });
    const participant2 = makeParticipant({ id: 'part-2', producers: [audioProducer2] });

    const room = makeRoom({ id: 'room-1', participants: [participant1, participant2] });

    const dependencies = {
      streamManager: makeStreamManager({ streams: [stream1] }),
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 2); // stream1 from streamManager, part-2 from roomManager
    assert.strictEqual(body[0].id, 'stream-1');
    assert.strictEqual(body[0].name, 'Existing Stream');
    assert.strictEqual(body[1].id, 'room-1_part-2');
    assert.strictEqual(body[1].participantId, 'part-2');
  });

  it('handles Map-based room.participants correctly', async () => {
    const audioProducer = makeProducer({ id: 'audio-prod-1', kind: 'audio' });
    const participant = makeParticipant({ id: 'part-1', producers: [audioProducer] });
    const room = makeRoom({ id: 'room-1', participants: [participant] });

    // Verify participants is a Map
    assert.ok(room.participants instanceof Map);

    const dependencies = {
      streamManager: null,
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].participantId, 'part-1');
  });

  it('handles participants with no producers (excludes from stream list)', async () => {
    const participantWithProducers = makeParticipant({
      id: 'part-1',
      producers: [makeProducer({ id: 'audio-prod-1', kind: 'audio' })]
    });
    const participantWithoutProducers = makeParticipant({ id: 'part-2', producers: [] });

    const room = makeRoom({ id: 'room-1', participants: [participantWithProducers, participantWithoutProducers] });

    const dependencies = {
      streamManager: null,
      roomManager: makeRoomManager({ rooms: [room] }),
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].participantId, 'part-1');
  });

  it('returns 500 on error (roomManager.getAllRooms throws)', async () => {
    const dependencies = {
      streamManager: null,
      roomManager: {
        getAllRooms: () => { throw new Error('Database connection failed'); }
      },
      nodeId: 'node-1'
    };
    const handler = getStreamsHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.ok(body.error);
    assert.strictEqual(body.error, 'Database connection failed');
  });
});
