'use strict';

/**
 * Unit tests for src/websocket/events/callEvents.js (hub#1450).
 *
 * Closes zero-coverage on the 11 socket.io event handlers that drive
 * in-call signaling — SFU side of the websocket-gateway hangout
 * integration loop (CLAUDE.md "Current focus"). Sibling of #1443
 * (HTTP /api/calls router) and #1449 (CallManager state machine).
 *
 * Includes audit F1 DTLS fingerprint-echo guard tests.
 *
 * Run: node --test test/websocket/callEvents.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const factory = require('../../src/websocket/events/callEvents');
const metrics = require('../../src/observability/metrics');

function mkSocket(id) { const e = []; return { id, emit(ev, p) { e.push({ ev, p }); }, e }; }
function mkIo(ids = []) { const m = new Map(); for (const i of ids) m.set(i, mkSocket(i)); return { sockets: { sockets: m } }; }
function mkCall(o = {}) {
  return {
    id: o.id || 'c1', roomId: o.roomId || 'room-c1', callerId: o.callerId || 'alice',
    status: o.status || 'ringing',
    participants: o.participants || new Map([
      ['alice', { id: 'alice', status: 'active' }],
      ['bob',   { id: 'bob',   status: 'ringing' }],
    ]),
  };
}
// SFU fingerprint used in transport stubs (non-echo shape)
const SFU_FP = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const SFU_DTLS = { fingerprints: [{ algorithm: 'sha-256', value: SFU_FP }], role: 'auto' };
const CLIENT_FP = '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';
const CLIENT_DTLS = { fingerprints: [{ algorithm: 'sha-256', value: CLIENT_FP }], role: 'client' };

function mkMgrs(over = {}) {
  return {
    cm: {
      createCall: async () => mkCall(),
      acceptCall: async (id) => mkCall({ id, status: 'ringing' }),
      rejectCall: async (id) => ({ id, status: 'REJECTED', callerId: 'alice', participants: new Map() }),
      removeParticipant: async (id) => mkCall({ id, status: 'ACTIVE' }),
      endCall: async () => true,
      muteParticipant: async () => true, unmuteParticipant: async () => true,
      holdCall: async () => true, unholdCall: async () => true,
      getCall: (id) => mkCall({ id }),
      ...over.cm,
    },
    tm: {
      connectTransport: async () => true,
      createProducer: async () => ({ id: 'prod-1', kind: 'audio' }),
      canConsume: () => true,
      createConsumer: async () => ({ id: 'cons-1', kind: 'audio', rtpParameters: {} }),
      createProducerTransport: async () => ({ id: 'pt', iceParameters: {}, iceCandidates: [], dtlsParameters: SFU_DTLS }),
      createConsumerTransport: async () => ({ id: 'ct', iceParameters: {}, iceCandidates: [], dtlsParameters: SFU_DTLS }),
      // getTransport is called by the fingerprint-echo guard in connect-transport
      getTransport: () => ({ dtlsParameters: SFU_DTLS }),
      ...over.tm,
    },
    rm: {
      addProducerToParticipant: async () => true,
      getRoom: () => ({ participants: new Map() }),
      joinRoom: async () => true,
      ...over.rm,
    },
  };
}
function mk(over = {}, io = mkIo()) {
  const m = mkMgrs(over);
  return { handlers: factory(m.cm, m.tm, m.rm, { webSocketHandler: { io } }), io };
}
function cb() { const r = { v: null }; return { fn: (v) => { r.v = v; }, r }; }
function mute() { const o = console.error; console.error = () => {}; return () => { console.error = o; }; }

describe('callEvents factory', () => {
  it('returns all 11 expected handlers', () => {
    const { handlers } = mk();
    for (const k of ['call.initiate','call.accept','call.reject','call.hangup','call.mute','call.unmute','call.hold','call.unhold','call.connect-transport','call.produce','call.consume']) {
      assert.equal(typeof handlers[k], 'function', `missing ${k}`);
    }
  });
});

describe('call.initiate', () => {
  it('serializes participants + emits call.incoming to existing callee sockets only', async () => {
    const { handlers, io } = mk({}, mkIo(['caller', 'cal-1', 'cal-2']));
    const c = cb();
    await handlers['call.initiate'](io.sockets.sockets.get('caller'), { calleeIds: ['cal-1','cal-2','absent'], metadata: { t: 1 } }, c.fn);
    assert.equal(c.r.v.callId, 'c1');
    assert.deepEqual(c.r.v.participants, [{ id: 'alice', status: 'active' }, { id: 'bob', status: 'ringing' }]);
    assert.equal(io.sockets.sockets.get('cal-1').e[0].ev, 'call.incoming');
    assert.equal(io.sockets.sockets.get('cal-2').e[0].ev, 'call.incoming');
  });

  it('skips fan-out when io null; manager error → callback({error})', async () => {
    const m = mkMgrs();
    const h1 = factory(m.cm, m.tm, m.rm, { webSocketHandler: null });
    const c1 = cb();
    await h1['call.initiate'](mkSocket('x'), { calleeIds: ['y'], metadata: {} }, c1.fn);
    assert.equal(c1.r.v.callId, 'c1');
    const { handlers } = mk({ cm: { createCall: async () => { throw new Error('cap'); } } });
    const c2 = cb(); const restore = mute();
    await handlers['call.initiate'](mkSocket('x'), { calleeIds: [], metadata: {} }, c2.fn);
    restore();
    assert.equal(c2.r.v.error, 'cap');
  });
});

describe('call.accept', () => {
  it('non-ACTIVE: emits call.accepted to all participants (accepter included, no excludeId)', async () => {
    const { handlers, io } = mk({}, mkIo(['alice', 'bob']));
    await handlers['call.accept'](io.sockets.sockets.get('bob'), { callId: 'c1' }, cb().fn);
    assert.equal(io.sockets.sockets.get('alice').e[0].ev, 'call.accepted');
    assert.equal(io.sockets.sockets.get('bob').e[0].ev, 'call.accepted');
  });

  it('ACTIVE: setupCallMedia per active participant → call.transport-created', async () => {
    let pt = 0, ct = 0, joined = 0;
    const over = {
      cm: { acceptCall: async (id) => mkCall({
        id, status: 'ACTIVE',
        participants: new Map([['alice', { id: 'alice', status: 'active' }], ['bob', { id: 'bob', status: 'active' }]]),
      }) },
      tm: {
        createProducerTransport: async () => { pt++; return { id: 'pt', iceParameters: {}, iceCandidates: [], dtlsParameters: SFU_DTLS }; },
        createConsumerTransport: async () => { ct++; return { id: 'ct', iceParameters: {}, iceCandidates: [], dtlsParameters: SFU_DTLS }; },
        getTransport: () => ({ dtlsParameters: SFU_DTLS }),
      },
      rm: { getRoom: () => ({ participants: new Map() }), joinRoom: async () => { joined++; } },
    };
    const { handlers, io } = mk(over, mkIo(['alice', 'bob']));
    await handlers['call.accept'](io.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
    assert.equal(pt, 2); assert.equal(ct, 2); assert.equal(joined, 2);
    for (const id of ['alice', 'bob']) {
      const evs = io.sockets.sockets.get(id).e.map(x => x.ev);
      assert.ok(evs.includes('call.accepted'));
      assert.ok(evs.includes('call.transport-created'));
      // Verify both sfuDtlsParameters (new) and dtlsParameters (legacy back-compat) are emitted
      const tce = io.sockets.sockets.get(id).e.find(x => x.ev === 'call.transport-created');
      assert.ok(tce, 'call.transport-created event must be present');
      assert.deepEqual(tce.p.producerTransport.sfuDtlsParameters, SFU_DTLS, 'producerTransport.sfuDtlsParameters must be set');
      assert.deepEqual(tce.p.producerTransport.dtlsParameters, SFU_DTLS, 'producerTransport.dtlsParameters (legacy) must be set');
      assert.deepEqual(tce.p.consumerTransport.sfuDtlsParameters, SFU_DTLS, 'consumerTransport.sfuDtlsParameters must be set');
      assert.deepEqual(tce.p.consumerTransport.dtlsParameters, SFU_DTLS, 'consumerTransport.dtlsParameters (legacy) must be set');
    }
  });

  it('setupCallMedia: skips ringing participants + no-socket participants; swallows allocator error', async () => {
    const over = {
      cm: { acceptCall: async (id) => mkCall({
        id, status: 'ACTIVE',
        participants: new Map([
          ['alice', { id: 'alice', status: 'active' }],
          ['bob',   { id: 'bob',   status: 'active' }],
          ['idle',  { id: 'idle',  status: 'ringing' }],
        ]),
      }) },
      tm: { createProducerTransport: async () => { throw new Error('alloc'); } },
    };
    const { handlers, io } = mk(over, mkIo(['alice']));
    const restore = mute();
    await handlers['call.accept'](io.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
    restore();
    const evs = io.sockets.sockets.get('alice').e.map(x => x.ev);
    assert.ok(evs.includes('call.accepted'));
    assert.ok(!evs.includes('call.transport-created'));
  });

  it('manager error → callback({error})', async () => {
    const { handlers } = mk({ cm: { acceptCall: async () => { throw new Error('nope'); } } });
    const c = cb(); const restore = mute();
    await handlers['call.accept'](mkSocket('x'), { callId: 'c1' }, c.fn);
    restore();
    assert.equal(c.r.v.error, 'nope');
  });
});

describe('call.reject', () => {
  it('emits call.rejected to caller socket; absent caller is a no-op; manager error → callback({error})', async () => {
    const { handlers, io } = mk({}, mkIo(['alice', 'bob']));
    await handlers['call.reject'](io.sockets.sockets.get('bob'), { callId: 'c1' }, cb().fn);
    assert.equal(io.sockets.sockets.get('alice').e[0].ev, 'call.rejected');
    assert.equal(io.sockets.sockets.get('alice').e[0].p.participantId, 'bob');
    const { handlers: h2 } = mk({ cm: { rejectCall: async (id) => ({ id, status: 'REJECTED', callerId: 'gone', participants: new Map() }) } }, mkIo([]));
    const c2 = cb();
    await h2['call.reject'](mkSocket('bob'), { callId: 'c1' }, c2.fn);
    assert.equal(c2.r.v.status, 'REJECTED');
    const { handlers: h3 } = mk({ cm: { rejectCall: async () => { throw new Error('bad'); } } });
    const c3 = cb(); const restore = mute();
    await h3['call.reject'](mkSocket('x'), { callId: 'c1' }, c3.fn);
    restore();
    assert.equal(c3.r.v.error, 'bad');
  });
});

describe('call.hangup', () => {
  it('actives remain: emits call.ended, does NOT call endCall', async () => {
    let ended = false;
    const over = { cm: {
      removeParticipant: async (id) => mkCall({ id, status: 'ACTIVE',
        participants: new Map([['alice', { status: 'active' }], ['bob', { status: 'active' }]]),
      }),
      endCall: async () => { ended = true; },
    } };
    const { handlers, io } = mk(over, mkIo(['alice', 'bob']));
    await handlers['call.hangup'](io.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
    assert.equal(ended, false);
    assert.equal(io.sockets.sockets.get('bob').e[0].ev, 'call.ended');
  });

  it('no actives left: invokes endCall before fan-out', async () => {
    let ended = false;
    const over = { cm: {
      removeParticipant: async (id) => mkCall({ id, status: 'ACTIVE',
        participants: new Map([['alice', { status: 'left' }]]),
      }),
      endCall: async () => { ended = true; },
    } };
    const { handlers, io } = mk(over, mkIo(['alice']));
    await handlers['call.hangup'](io.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
    assert.equal(ended, true);
  });

  it('manager error → callback({error})', async () => {
    const { handlers } = mk({ cm: { removeParticipant: async () => { throw new Error('gone'); } } });
    const c = cb(); const restore = mute();
    await handlers['call.hangup'](mkSocket('x'), { callId: 'c1' }, c.fn);
    restore();
    assert.equal(c.r.v.error, 'gone');
  });
});

describe('toggle handlers (mute/unmute/hold/unhold)', () => {
  const cases = [
    { ev: 'call.mute',   mgr: 'muteParticipant',   emit: 'call.participant-muted' },
    { ev: 'call.unmute', mgr: 'unmuteParticipant', emit: 'call.participant-unmuted' },
    { ev: 'call.hold',   mgr: 'holdCall',          emit: 'call.participant-hold' },
    { ev: 'call.unhold', mgr: 'unholdCall',        emit: 'call.participant-unhold' },
  ];
  for (const c of cases) {
    it(`${c.ev}: delegates + emits ${c.emit} excluding self; null call early-return; error → callback({error})`, async () => {
      const { handlers, io } = mk({}, mkIo(['alice', 'bob']));
      await handlers[c.ev](io.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
      assert.equal(io.sockets.sockets.get('alice').e.length, 0);
      assert.equal(io.sockets.sockets.get('bob').e[0].ev, c.emit);
      const { handlers: h2, io: io2 } = mk({ cm: { getCall: () => null } }, mkIo(['alice', 'bob']));
      await h2[c.ev](io2.sockets.sockets.get('alice'), { callId: 'c1' }, cb().fn);
      assert.equal(io2.sockets.sockets.get('bob').e.length, 0);
      const { handlers: h3 } = mk({ cm: { [c.mgr]: async () => { throw new Error('m'); } } });
      const cb3 = cb(); const restore = mute();
      await h3[c.ev](mkSocket('x'), { callId: 'c1' }, cb3.fn);
      restore();
      assert.equal(cb3.r.v.error, 'm');
    });
  }
});

describe('call.connect-transport', () => {
  it('happy: delegates to transportManager.connectTransport with client fingerprint; error → callback({error})', async () => {
    let args = null;
    const { handlers } = mk({ tm: { connectTransport: async (tid, dtls) => { args = { tid, dtls }; }, getTransport: () => ({ dtlsParameters: SFU_DTLS }) } });
    const c = cb();
    await handlers['call.connect-transport'](mkSocket('x'), { transportId: 't1', dtlsParameters: CLIENT_DTLS }, c.fn);
    assert.equal(c.r.v.success, true);
    assert.deepEqual(args, { tid: 't1', dtls: CLIENT_DTLS });
    const { handlers: h2 } = mk({ tm: { connectTransport: async () => { throw new Error('dtls'); }, getTransport: () => null } });
    const c2 = cb(); const restore = mute();
    await h2['call.connect-transport'](mkSocket('x'), {}, c2.fn);
    restore();
    assert.equal(c2.r.v.error, 'dtls');
  });

  it('fingerprint-echo guard: rejects when caller echoes SFU fingerprint + increments metric', async () => {
    let connected = false;
    const { handlers } = mk({ tm: {
      connectTransport: async () => { connected = true; },
      getTransport: () => ({ dtlsParameters: SFU_DTLS }),
    } });
    // Snapshot the counter before the call
    const before = await metrics.counters.dtlsFingerprintEcho.get();
    const beforeVal = (before.values.find(v => v.labels.source === 'callEvents') || { value: 0 }).value;

    const c = cb(); const restore = mute();
    // Send the SFU's own fingerprint as if it were the client's
    await handlers['call.connect-transport'](mkSocket('x'), { transportId: 't1', dtlsParameters: SFU_DTLS }, c.fn);
    restore();
    assert.equal(connected, false, 'connectTransport must NOT be called on echo');
    assert.ok(c.r.v.error, 'callback must receive error');
    assert.ok(c.r.v.error.includes('sfuDtlsParameters'), 'error message must name sfuDtlsParameters');

    const after = await metrics.counters.dtlsFingerprintEcho.get();
    const afterVal = (after.values.find(v => v.labels.source === 'callEvents') || { value: 0 }).value;
    assert.equal(afterVal, beforeVal + 1, 'lvs_dtls_fingerprint_echo_total{source=callEvents} must increment by 1');
  });

  it('fingerprint-echo guard: passes through when fingerprints differ (real client shape)', async () => {
    let connected = false;
    const { handlers } = mk({ tm: {
      connectTransport: async () => { connected = true; },
      getTransport: () => ({ dtlsParameters: SFU_DTLS }),
    } });
    const c = cb();
    await handlers['call.connect-transport'](mkSocket('x'), { transportId: 't1', dtlsParameters: CLIENT_DTLS }, c.fn);
    assert.equal(connected, true, 'connectTransport must be called when fingerprints differ');
    assert.equal(c.r.v.success, true);
  });

  it('fingerprint-echo guard: no-ops when getTransport returns null (transport not found yet)', async () => {
    let connected = false;
    const { handlers } = mk({ tm: {
      connectTransport: async () => { connected = true; },
      getTransport: () => null,
    } });
    const c = cb();
    // Even if we pass SFU_DTLS, guard can't compare (no transport) so it passes through
    await handlers['call.connect-transport'](mkSocket('x'), { transportId: 't1', dtlsParameters: SFU_DTLS }, c.fn);
    assert.equal(connected, true);
    assert.equal(c.r.v.success, true);
  });
});

describe('call.produce', () => {
  it('creates producer, links via roomManager, fans out excluding self', async () => {
    let linked = null;
    const over = { rm: { addProducerToParticipant: async (room, pid, prodId) => { linked = { room, pid, prodId }; } } };
    const { handlers, io } = mk(over, mkIo(['alice', 'bob']));
    const c = cb();
    await handlers['call.produce'](io.sockets.sockets.get('alice'), { callId: 'c1', transportId: 'pt', rtpParameters: {} }, c.fn);
    assert.equal(c.r.v.producerId, 'prod-1');
    assert.deepEqual(linked, { room: 'room-c1', pid: 'alice', prodId: 'prod-1' });
    assert.equal(io.sockets.sockets.get('alice').e.length, 0);
    assert.equal(io.sockets.sockets.get('bob').e[0].ev, 'call.new-producer');
  });

  it('throws Call not found when getCall returns null; skips fan-out when io null', async () => {
    const { handlers } = mk({ cm: { getCall: () => null } });
    const c = cb(); const restore = mute();
    await handlers['call.produce'](mkSocket('x'), { callId: 'c1', transportId: 'pt', rtpParameters: {} }, c.fn);
    restore();
    assert.equal(c.r.v.error, 'Call not found');
    const m = mkMgrs();
    const h2 = factory(m.cm, m.tm, m.rm, { webSocketHandler: null });
    const c2 = cb();
    await h2['call.produce'](mkSocket('alice'), { callId: 'c1', transportId: 'pt', rtpParameters: {} }, c2.fn);
    assert.equal(c2.r.v.producerId, 'prod-1');
  });
});

describe('call.consume', () => {
  it('happy: creates consumer using participant.consumerTransportId', async () => {
    let consumeTid = null;
    const over = {
      cm: { getCall: () => mkCall({ participants: new Map([['alice', { id: 'alice', consumerTransportId: 'my-ct' }]]) }) },
      tm: {
        canConsume: (tid) => { consumeTid = tid; return true; },
        createConsumer: async (tid, opts) => ({ id: 'cons-99', kind: 'audio', rtpParameters: opts.rtpCapabilities }),
      },
    };
    const { handlers } = mk(over);
    const c = cb();
    await handlers['call.consume'](mkSocket('alice'), { callId: 'c1', producerId: 'p-x', rtpCapabilities: { codec: 'opus' } }, c.fn);
    assert.equal(c.r.v.consumerId, 'cons-99');
    assert.equal(consumeTid, 'my-ct');
  });

  it('three error guards: Call not found / Consumer transport not found / Cannot consume', async () => {
    const { handlers: h1 } = mk({ cm: { getCall: () => null } });
    const c1 = cb(); const r1 = mute();
    await h1['call.consume'](mkSocket('x'), {}, c1.fn);
    r1();
    assert.equal(c1.r.v.error, 'Call not found');
    const { handlers: h2 } = mk({ cm: { getCall: () => mkCall({ participants: new Map([['alice', { id: 'alice' }]]) }) } });
    const c2 = cb(); const r2 = mute();
    await h2['call.consume'](mkSocket('alice'), { callId: 'c1', producerId: 'p', rtpCapabilities: {} }, c2.fn);
    r2();
    assert.equal(c2.r.v.error, 'Consumer transport not found for participant');
    const { handlers: h3 } = mk({
      cm: { getCall: () => mkCall({ participants: new Map([['alice', { id: 'alice', consumerTransportId: 'ct' }]]) }) },
      tm: { canConsume: () => false },
    });
    const c3 = cb(); const r3 = mute();
    await h3['call.consume'](mkSocket('alice'), { callId: 'c1', producerId: 'p', rtpCapabilities: {} }, c3.fn);
    r3();
    assert.equal(c3.r.v.error, 'Cannot consume with given rtpCapabilities');
  });
});
