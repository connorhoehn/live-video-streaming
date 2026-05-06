/**
 * Unit tests for room API endpoints (create, get, delete).
 *
 * The room CRUD endpoints manage room lifecycle and integrate with
 * distributed-core for cluster ownership. Used by operators for room
 * management and multi-pod routing.
 *
 * Validates:
 *   createRoom:
 *     - Returns 201 with roomId + router capabilities
 *     - Sets room router and claims ownership in cluster
 *     - Handles metadata and settings from request body
 *     - Returns 500 on roomManager failure
 *   getRoomInfo:
 *     - Returns 200 with room info (id, participants, metadata, settings)
 *     - Returns 307 redirect when room owned by different node
 *     - Returns 404 when room not found
 *     - Correctly maps participants Map to array
 *   deleteRoom:
 *     - Returns 204 on successful deletion
 *     - Calls roomManager.closeRoom and releases cluster ownership
 *     - Returns 404 when room not found
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const createRoomHandler = require('../../src/api/rooms/createRoom');
const getRoomInfoHandler = require('../../src/api/rooms/getRoomInfo');
const deleteRoomHandler = require('../../src/api/rooms/deleteRoom');
const joinRoomHandler = require('../../src/api/rooms/joinRoom');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ params = {}, body = {} } = {}) {
  return { method: 'POST', params, body, query: {} };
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

function makeRouter({ id = 'router-1', rtpCapabilities = { codecs: [] } } = {}) {
  return { id, rtpCapabilities };
}

function makeParticipant({ id, metadata = {} } = {}) {
  return { id, metadata };
}

function makeRoom({ id, participants = [], metadata = {}, settings = {}, createdAt = new Date() } = {}) {
  const participantMap = new Map();
  participants.forEach(p => participantMap.set(p.id, p));
  return {
    id,
    participants: participantMap,
    metadata,
    settings: { maxParticipants: 100, ...settings },
    createdAt
  };
}

function makeRoomManager({ rooms = [], createError = null, closeError = null } = {}) {
  const roomMap = new Map();
  rooms.forEach(r => roomMap.set(r.id, r));

  return {
    createRoom: async (options) => {
      if (createError) throw createError;
      const room = makeRoom({ id: options.roomId || 'new-room', metadata: options.metadata, settings: options.settings });
      roomMap.set(room.id, room);
      return room;
    },
    setRoomRouter: async (roomId, routerId) => {
      // Mock implementation
    },
    getRoom: (roomId) => roomMap.get(roomId) || null,
    closeRoom: async (roomId) => {
      if (closeError) throw closeError;
      const room = roomMap.get(roomId);
      if (!room) throw new Error('Room not found');
      roomMap.delete(roomId);
    }
  };
}

function makeClusterAdapter({ entities = {}, claimError = null } = {}) {
  return {
    roomScope: {
      isLocal: (roomId) => {
        const entity = entities[roomId];
        return !entity || entity.ownerNodeId === 'local-node';
      },
      getEntity: (roomId) => entities[roomId] || null,
      claim: async (roomId, options) => {
        if (claimError) throw claimError;
        entities[roomId] = { ownerNodeId: 'local-node', metadata: options.metadata };
      },
      release: async (roomId) => {
        delete entities[roomId];
      }
    }
  };
}

// ── Tests: createRoom ────────────────────────────────────────────────────────

describe('POST /api/rooms (createRoom)', () => {
  it('returns 201 with roomId and router capabilities on success', async () => {
    const dependencies = {
      roomManager: makeRoomManager(),
      router: makeRouter({ id: 'router-1', rtpCapabilities: { codecs: ['VP8'] } }),
      clusterAdapter: null
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({ body: { metadata: { name: 'test' }, settings: {} } });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 201);
    const body = res._getBody();
    assert.ok(body.roomId);
    assert.strictEqual(body.router.id, 'router-1');
    assert.deepStrictEqual(body.router.rtpCapabilities, { codecs: ['VP8'] });
  });

  it('sets room router via roomManager.setRoomRouter', async () => {
    let setRouterCalled = false;
    let setRouterArgs = null;

    const roomManager = makeRoomManager();
    roomManager.setRoomRouter = async (roomId, routerId) => {
      setRouterCalled = true;
      setRouterArgs = { roomId, routerId };
    };

    const dependencies = {
      roomManager,
      router: makeRouter({ id: 'router-1' }),
      clusterAdapter: null
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({ body: {} });
    const res = makeRes();

    await handler(req, res);

    assert.ok(setRouterCalled, 'setRoomRouter should be called');
    assert.strictEqual(setRouterArgs.routerId, 'router-1');
  });

  it('claims room in clusterAdapter.roomScope when available', async () => {
    let claimCalled = false;
    let claimArgs = null;

    const clusterAdapter = makeClusterAdapter();
    const originalClaim = clusterAdapter.roomScope.claim;
    clusterAdapter.roomScope.claim = async (roomId, options) => {
      claimCalled = true;
      claimArgs = { roomId, options };
      return originalClaim.call(clusterAdapter.roomScope, roomId, options);
    };

    const dependencies = {
      roomManager: makeRoomManager(),
      router: makeRouter({ id: 'router-1' }),
      clusterAdapter
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({ body: { metadata: { purpose: 'test' } } });
    const res = makeRes();

    await handler(req, res);

    assert.ok(claimCalled, 'roomScope.claim should be called');
    assert.strictEqual(claimArgs.options.metadata.routerId, 'router-1');
    assert.strictEqual(claimArgs.options.metadata.purpose, 'test');
  });

  it('handles metadata and settings from request body', async () => {
    let createdRoomOptions = null;

    const roomManager = makeRoomManager();
    const originalCreate = roomManager.createRoom;
    roomManager.createRoom = async (options) => {
      createdRoomOptions = options;
      return originalCreate.call(roomManager, options);
    };

    const dependencies = {
      roomManager,
      router: makeRouter(),
      clusterAdapter: null
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({
      body: {
        metadata: { owner: 'user1', purpose: 'testing' },
        settings: { maxParticipants: 50 }
      }
    });
    const res = makeRes();

    await handler(req, res);

    assert.deepStrictEqual(createdRoomOptions.metadata, { owner: 'user1', purpose: 'testing' });
    assert.deepStrictEqual(createdRoomOptions.settings, { maxParticipants: 50 });
  });

  it('returns 500 when roomManager.createRoom fails', async () => {
    const dependencies = {
      roomManager: makeRoomManager({ createError: new Error('database failure') }),
      router: makeRouter(),
      clusterAdapter: null
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({ body: {} });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'database failure');
  });

  it('continues successfully even if clusterAdapter.claim fails', async () => {
    const dependencies = {
      roomManager: makeRoomManager(),
      router: makeRouter(),
      clusterAdapter: makeClusterAdapter({ claimError: new Error('claim failed') })
    };
    const handler = createRoomHandler(dependencies);
    const req = makeReq({ body: {} });
    const res = makeRes();

    await handler(req, res);

    // Should still return 201 despite claim failure (logged as warning)
    assert.strictEqual(res._getStatus(), 201);
    const body = res._getBody();
    assert.ok(body.roomId);
  });
});

// ── Tests: getRoomInfo ───────────────────────────────────────────────────────

describe('GET /api/rooms/:roomId (getRoomInfo)', () => {
  it('returns 200 with room info when room exists locally', async () => {
    const participant1 = makeParticipant({ id: 'part-1', metadata: { name: 'Alice' } });
    const participant2 = makeParticipant({ id: 'part-2', metadata: { name: 'Bob' } });
    const room = makeRoom({
      id: 'room-1',
      participants: [participant1, participant2],
      metadata: { purpose: 'meeting' },
      settings: { maxParticipants: 10 },
      createdAt: new Date('2026-05-05T10:00:00Z')
    });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      clusterAdapter: null
    };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    const body = res._getBody();
    assert.strictEqual(body.id, 'room-1');
    assert.strictEqual(body.participants.length, 2);
    assert.strictEqual(body.participants[0].id, 'part-1');
    assert.strictEqual(body.participants[0].metadata.name, 'Alice');
    assert.strictEqual(body.participants[1].id, 'part-2');
    assert.deepStrictEqual(body.metadata, { purpose: 'meeting' });
    assert.deepStrictEqual(body.settings, { maxParticipants: 10 });
    assert.ok(body.createdAt);
  });

  it('returns 307 redirect when room owned by different node', async () => {
    const clusterAdapter = makeClusterAdapter({
      entities: {
        'room-1': { ownerNodeId: 'remote-node-42', metadata: {} }
      }
    });

    const dependencies = {
      roomManager: makeRoomManager(),
      clusterAdapter
    };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res._getStatus(), 307);
    const body = res._getBody();
    assert.strictEqual(body.redirect, true);
    assert.strictEqual(body.nodeId, 'remote-node-42');
    assert.strictEqual(body.roomId, 'room-1');
  });

  it('returns 404 when room not found', async () => {
    const dependencies = {
      roomManager: makeRoomManager({ rooms: [] }),
      clusterAdapter: null
    };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'nonexistent' } });
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res._getStatus(), 404);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Room not found');
  });

  it('returns 500 on error', async () => {
    const roomManager = {
      getRoom: () => { throw new Error('unexpected error'); }
    };

    const dependencies = { roomManager, clusterAdapter: null };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'unexpected error');
  });

  it('correctly maps participants Map to array', async () => {
    const room = makeRoom({
      id: 'room-1',
      participants: [
        makeParticipant({ id: 'p1', metadata: { role: 'host' } }),
        makeParticipant({ id: 'p2', metadata: { role: 'guest' } }),
        makeParticipant({ id: 'p3', metadata: { role: 'viewer' } })
      ]
    });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      clusterAdapter: null
    };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.participants.length, 3);
    assert.ok(Array.isArray(body.participants));
    assert.strictEqual(body.participants[0].id, 'p1');
    assert.strictEqual(body.participants[1].id, 'p2');
    assert.strictEqual(body.participants[2].id, 'p3');
  });

  it('handles empty participants Map', async () => {
    const room = makeRoom({ id: 'room-1', participants: [] });

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      clusterAdapter: null
    };
    const handler = getRoomInfoHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.participants.length, 0);
    assert.ok(Array.isArray(body.participants));
  });
});

// ── Tests: deleteRoom ────────────────────────────────────────────────────────

describe('DELETE /api/rooms/:roomId (deleteRoom)', () => {
  it('returns 200 on successful deletion', async () => {
    const room = makeRoom({ id: 'room-1' });
    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      clusterAdapter: null
    };
    const handler = deleteRoomHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 200);
    const body = res._getBody();
    assert.strictEqual(body.message, 'Room closed successfully');
  });

  it('calls roomManager.closeRoom', async () => {
    let closeRoomCalled = false;
    let closeRoomArgs = null;

    const room = makeRoom({ id: 'room-1' });
    const roomManager = makeRoomManager({ rooms: [room] });
    const originalClose = roomManager.closeRoom;
    roomManager.closeRoom = async (roomId) => {
      closeRoomCalled = true;
      closeRoomArgs = roomId;
      return originalClose.call(roomManager, roomId);
    };

    const dependencies = { roomManager, clusterAdapter: null };
    const handler = deleteRoomHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    await handler(req, res);

    assert.ok(closeRoomCalled, 'closeRoom should be called');
    assert.strictEqual(closeRoomArgs, 'room-1');
  });

  it('releases room ownership in clusterAdapter.roomScope when available', async () => {
    let releaseCalled = false;
    let releaseArgs = null;

    const room = makeRoom({ id: 'room-1' });
    const clusterAdapter = makeClusterAdapter();
    const originalRelease = clusterAdapter.roomScope.release;
    clusterAdapter.roomScope.release = async (roomId) => {
      releaseCalled = true;
      releaseArgs = roomId;
      return originalRelease.call(clusterAdapter.roomScope, roomId);
    };

    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room] }),
      clusterAdapter
    };
    const handler = deleteRoomHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    await handler(req, res);

    assert.ok(releaseCalled, 'roomScope.release should be called');
    assert.strictEqual(releaseArgs, 'room-1');
  });

  it('returns 404 when room not found', async () => {
    const dependencies = {
      roomManager: makeRoomManager({ rooms: [] }),
      clusterAdapter: null
    };
    const handler = deleteRoomHandler(dependencies);
    const req = makeReq({ params: { roomId: 'nonexistent' } });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 404);
    const body = res._getBody();
    assert.strictEqual(body.error, 'Room not found');
  });

  it('returns 500 on closeRoom failure', async () => {
    const room = makeRoom({ id: 'room-1' });
    const dependencies = {
      roomManager: makeRoomManager({ rooms: [room], closeError: new Error('cleanup failed') }),
      clusterAdapter: null
    };
    const handler = deleteRoomHandler(dependencies);
    const req = makeReq({ params: { roomId: 'room-1' } });
    const res = makeRes();

    await handler(req, res);

    assert.strictEqual(res._getStatus(), 500);
    const body = res._getBody();
    assert.strictEqual(body.error, 'cleanup failed');
  });
});

// ── Tests: joinRoom ──────────────────────────────────────────────────────────

function makeJoinableRoomManager({ room = null, routerId = null } = {}) {
  return {
    getRoom: (id) => (room && room.id === id ? room : null),
    joinRoom: async () => {},
    getRoomRouterId: () => routerId,
  };
}

function makeRouterManager({ router = null } = {}) {
  return { getRouter: () => router };
}

describe('POST /api/rooms/:roomId/join (joinRoom)', () => {
  it('returns 400 when roomId is missing', async () => {
    const deps = {
      roomManager: makeJoinableRoomManager(),
      routerManager: makeRouterManager(),
      router: null,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { participantId: 'p1' } }), res);
    assert.strictEqual(res._getStatus(), 400);
    assert.ok(res._getBody().error.includes('roomId'));
  });

  it('returns 400 when participantId is missing', async () => {
    const deps = {
      roomManager: makeJoinableRoomManager(),
      routerManager: makeRouterManager(),
      router: null,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'room-1' } }), res);
    assert.strictEqual(res._getStatus(), 400);
    assert.ok(res._getBody().error.includes('participantId'));
  });

  it('returns 307 redirect when clusterAdapter routes to another node', async () => {
    const clusterAdapter = {
      roomScope: {
        isLocal: () => false,
        route: async () => ({ isLocal: false, nodeId: 'remote-42', address: '10.0.0.2', port: 3002 }),
      },
    };
    const deps = {
      roomManager: makeJoinableRoomManager(),
      routerManager: makeRouterManager(),
      router: null,
      clusterAdapter,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'room-1', participantId: 'p1' } }), res);
    assert.strictEqual(res._getStatus(), 307);
    assert.strictEqual(res._getBody().redirect, true);
    assert.strictEqual(res._getBody().nodeId, 'remote-42');
    assert.strictEqual(res._getBody().roomId, 'room-1');
  });

  it('returns 404 when room not found locally', async () => {
    const deps = {
      roomManager: makeJoinableRoomManager({ room: null }),
      routerManager: makeRouterManager(),
      router: null,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'no-room', participantId: 'p1' } }), res);
    assert.strictEqual(res._getStatus(), 404);
    assert.strictEqual(res._getBody().error, 'Room not found');
  });

  it('returns 500 when no router available for room', async () => {
    const room = makeRoom({ id: 'room-1' });
    const deps = {
      roomManager: makeJoinableRoomManager({ room, routerId: 'r1' }),
      routerManager: makeRouterManager({ router: null }),
      router: null,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'room-1', participantId: 'p1' } }), res);
    assert.strictEqual(res._getStatus(), 500);
    assert.ok(res._getBody().error.includes('Router not found'));
  });

  it('returns 200 with routerId and rtpCapabilities on success', async () => {
    const room = makeRoom({ id: 'room-1' });
    const mockRouter = { id: 'r1', rtpCapabilities: { codecs: ['VP8'] } };
    const deps = {
      roomManager: makeJoinableRoomManager({ room, routerId: 'r1' }),
      routerManager: makeRouterManager({ router: mockRouter }),
      router: null,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'room-1', participantId: 'p1', metadata: { name: 'Alice' } } }), res);
    assert.strictEqual(res._getStatus(), 200);
    assert.strictEqual(res._getBody().roomId, 'room-1');
    assert.strictEqual(res._getBody().routerId, 'r1');
    assert.deepStrictEqual(res._getBody().rtpCapabilities, { codecs: ['VP8'] });
  });

  it('falls back to dep.router when routerManager.getRouter returns null', async () => {
    const room = makeRoom({ id: 'room-1' });
    const fallback = { id: 'fb-r', rtpCapabilities: { codecs: ['H264'] } };
    const deps = {
      roomManager: makeJoinableRoomManager({ room, routerId: null }),
      routerManager: makeRouterManager({ router: null }),
      router: fallback,
      clusterAdapter: null,
    };
    const res = makeRes();
    await joinRoomHandler(deps)(makeReq({ body: { roomId: 'room-1', participantId: 'p1' } }), res);
    assert.strictEqual(res._getStatus(), 200);
    assert.deepStrictEqual(res._getBody().rtpCapabilities, { codecs: ['H264'] });
  });
});
