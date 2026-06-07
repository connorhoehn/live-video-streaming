'use strict';

/**
 * Unit tests for src/websocket/events/roomEvents.js (hub#1455).
 *
 * Closes zero-coverage on the 6 room/participant socket.io handlers
 * (join-room / leave-room / get-room-participants / room-message /
 * update-participant-metadata / get-room-info). Sibling of hub#1450
 * (callEvents) — together they form the socket.io surface beneath
 * the hangout flow consumed by websocket-gateway.
 *
 * Run: node --test test/websocket/roomEvents.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const factory = require('../../src/websocket/events/roomEvents');

function mkSocket(id) {
  const e = [], joined = [], left = [], toCalls = [];
  return {
    id: id || 's1',
    e, joined, left, toCalls,
    join(ch) { joined.push(ch); },
    leave(ch) { left.push(ch); },
    emit(ev, p) { e.push({ ev, p }); },
    to(ch) {
      return { emit: (ev, p) => { toCalls.push({ ch, ev, p }); } };
    },
  };
}

function mkRoomMgr(over = {}) {
  return {
    getRoom: () => ({ metadata: { name: 'r1' } }),
    createRoom: async () => ({ metadata: { name: 'r1' } }),
    joinRoom: async () => true,
    removeParticipant: async () => true,
    getRoomParticipants: async () => [{ id: 'p1' }, { id: 'p2' }],
    getParticipant: async () => ({ metadata: { displayName: 'Alice' } }),
    updateParticipantMetadata: async () => true,
    getRoomRouterId: () => 'router-1',
    ...over,
  };
}

function mkRouterMgr(over = {}) {
  return {
    getRouter: () => ({ rtpCapabilities: { codecs: ['opus'] } }),
    ...over,
  };
}

function mkFactory(over = {}) {
  const rm = mkRoomMgr(over.rm);
  const rtm = mkRouterMgr(over.rtm);
  const router = over.router || { rtpCapabilities: { codecs: ['fallback'] } };
  const nodeId = over.nodeId || 'node-1';
  return { handlers: factory(rm, rtm, router, nodeId), rm, rtm, router, nodeId };
}

describe('roomEvents factory', () => {
  it('returns all 6 expected handlers', () => {
    const { handlers } = mkFactory();
    for (const k of ['join-room','leave-room','get-room-participants','room-message','update-participant-metadata','get-room-info']) {
      assert.equal(typeof handlers[k], 'function', `missing ${k}`);
    }
  });
});

describe('join-room', () => {
  it('reuses existing room: skips createRoom, joins, emits room-joined + fans out participant-joined', async () => {
    let createCalled = false;
    const { handlers } = mkFactory({ rm: { createRoom: async () => { createCalled = true; return {}; } } });
    const sock = mkSocket('s-alice');
    await handlers['join-room'](sock, { roomId: 'r1', participantId: 'alice', displayName: 'Alice' });
    assert.equal(createCalled, false);
    assert.deepEqual(sock.joined, ['room:r1']);
    assert.equal(sock.e[0].ev, 'room-joined');
    assert.equal(sock.e[0].p.roomId, 'r1');
    assert.equal(sock.e[0].p.participantId, 'alice');
    assert.deepEqual(sock.e[0].p.routerRtpCapabilities, { codecs: ['opus'] });
    assert.equal(sock.e[0].p.nodeId, 'node-1');
    assert.equal(sock.toCalls[0].ch, 'room:r1');
    assert.equal(sock.toCalls[0].ev, 'participant-joined');
    assert.equal(sock.toCalls[0].p.participantId, 'alice');
  });

  it('missing room: invokes createRoom with metadata.name = roomId', async () => {
    let createArgs = null;
    const { handlers } = mkFactory({ rm: {
      getRoom: () => null,
      createRoom: async (args) => { createArgs = args; return { metadata: args.metadata }; },
    } });
    const sock = mkSocket();
    await handlers['join-room'](sock, { roomId: 'new-room', participantId: 'p1', displayName: 'P' });
    assert.deepEqual(createArgs, { roomId: 'new-room', metadata: { name: 'new-room' } });
  });

  it('routerRtpCapabilities falls back to default router when getRouter returns null', async () => {
    const { handlers } = mkFactory({ rtm: { getRouter: () => null } });
    const sock = mkSocket();
    await handlers['join-room'](sock, { roomId: 'r1', participantId: 'p', displayName: 'P' });
    assert.deepEqual(sock.e[0].p.routerRtpCapabilities, { codecs: ['fallback'] });
  });

  it('manager error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: { joinRoom: async () => { throw new Error('full'); } } });
    const sock = mkSocket();
    await handlers['join-room'](sock, { roomId: 'r1', participantId: 'p', displayName: 'P' });
    const err = sock.e.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'full');
  });
});

describe('leave-room', () => {
  it('happy: removes participant, leaves socket room, fans out participant-left', async () => {
    let removed = null;
    const { handlers } = mkFactory({ rm: { removeParticipant: async (rid, pid) => { removed = { rid, pid }; } } });
    const sock = mkSocket();
    await handlers['leave-room'](sock, { roomId: 'r1', participantId: 'alice' });
    assert.deepEqual(removed, { rid: 'r1', pid: 'alice' });
    assert.deepEqual(sock.left, ['room:r1']);
    assert.equal(sock.toCalls[0].ch, 'room:r1');
    assert.equal(sock.toCalls[0].ev, 'participant-left');
    assert.equal(sock.toCalls[0].p.participantId, 'alice');
  });

  it('error path: swallows error, does NOT emit error to socket (matches source)', async () => {
    const { handlers } = mkFactory({ rm: { removeParticipant: async () => { throw new Error('gone'); } } });
    const sock = mkSocket();
    await handlers['leave-room'](sock, { roomId: 'r1', participantId: 'p' });
    assert.equal(sock.e.length, 0);
    assert.equal(sock.left.length, 0);
  });
});

describe('get-room-participants', () => {
  it('happy: emits room-participants with list', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    await handlers['get-room-participants'](sock, { roomId: 'r1' });
    assert.equal(sock.e[0].ev, 'room-participants');
    assert.deepEqual(sock.e[0].p, { roomId: 'r1', participants: [{ id: 'p1' }, { id: 'p2' }] });
  });

  it('error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: { getRoomParticipants: async () => { throw new Error('idx'); } } });
    const sock = mkSocket();
    await handlers['get-room-participants'](sock, { roomId: 'r1' });
    const err = sock.e.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'idx');
  });
});

describe('room-message', () => {
  it('happy: broadcasts room-message with displayName + timestamp to room channel (excludes sender via socket.to)', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    await handlers['room-message'](sock, { roomId: 'r1', message: 'hi', participantId: 'alice' });
    const broadcast = sock.toCalls[0];
    assert.equal(broadcast.ch, 'room:r1');
    assert.equal(broadcast.ev, 'room-message');
    assert.equal(broadcast.p.message, 'hi');
    assert.equal(broadcast.p.displayName, 'Alice');
    assert.ok(typeof broadcast.p.timestamp === 'string' && broadcast.p.timestamp.length > 0);
  });

  it('participant not found: silent no-op (no broadcast, no error)', async () => {
    const { handlers } = mkFactory({ rm: { getParticipant: async () => null } });
    const sock = mkSocket();
    await handlers['room-message'](sock, { roomId: 'r1', message: 'hi', participantId: 'ghost' });
    assert.equal(sock.toCalls.length, 0);
    assert.equal(sock.e.length, 0);
  });

  it('participant.metadata absent: displayName resolves to undefined without throwing', async () => {
    const { handlers } = mkFactory({ rm: { getParticipant: async () => ({}) } });
    const sock = mkSocket();
    await handlers['room-message'](sock, { roomId: 'r1', message: 'hi', participantId: 'p' });
    assert.equal(sock.toCalls[0].p.displayName, undefined);
  });

  it('error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: { getParticipant: async () => { throw new Error('bad'); } } });
    const sock = mkSocket();
    await handlers['room-message'](sock, { roomId: 'r1', message: 'hi', participantId: 'p' });
    const err = sock.e.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'bad');
  });
});

describe('update-participant-metadata', () => {
  it('happy: calls updateParticipantMetadata + broadcasts participant-updated', async () => {
    let updated = null;
    const { handlers } = mkFactory({ rm: {
      updateParticipantMetadata: async (rid, pid, meta) => { updated = { rid, pid, meta }; },
    } });
    const sock = mkSocket();
    await handlers['update-participant-metadata'](sock, { roomId: 'r1', participantId: 'alice', metadata: { mood: 'happy' } });
    assert.deepEqual(updated, { rid: 'r1', pid: 'alice', meta: { mood: 'happy' } });
    assert.equal(sock.toCalls[0].ch, 'room:r1');
    assert.equal(sock.toCalls[0].ev, 'participant-updated');
    assert.deepEqual(sock.toCalls[0].p.metadata, { mood: 'happy' });
  });

  it('error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: { updateParticipantMetadata: async () => { throw new Error('reject'); } } });
    const sock = mkSocket();
    await handlers['update-participant-metadata'](sock, { roomId: 'r1', participantId: 'p', metadata: {} });
    const err = sock.e.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'reject');
  });
});

describe('get-room-info', () => {
  it('room exists: emits room-info with metadata + participantCount + participants', async () => {
    const { handlers } = mkFactory({ rm: {
      getRoom: () => ({ metadata: { name: 'r1', topic: 'demo' } }),
      getRoomParticipants: async () => [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    } });
    const sock = mkSocket();
    await handlers['get-room-info'](sock, { roomId: 'r1' });
    assert.equal(sock.e[0].ev, 'room-info');
    assert.deepEqual(sock.e[0].p, {
      roomId: 'r1',
      metadata: { name: 'r1', topic: 'demo' },
      participantCount: 3,
      participants: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    });
  });

  it('room missing: emits room-info with exists:false', async () => {
    const { handlers } = mkFactory({ rm: { getRoom: () => null } });
    const sock = mkSocket();
    await handlers['get-room-info'](sock, { roomId: 'gone' });
    assert.equal(sock.e[0].ev, 'room-info');
    assert.deepEqual(sock.e[0].p, { roomId: 'gone', exists: false });
  });

  it('error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: {
      getRoom: () => ({ metadata: {} }),
      getRoomParticipants: async () => { throw new Error('idx'); },
    } });
    const sock = mkSocket();
    await handlers['get-room-info'](sock, { roomId: 'r1' });
    const err = sock.e.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'idx');
  });
});
