'use strict';

/**
 * Unit tests for src/websocket/events/webrtcEvents.js (hub#1456).
 *
 * Closes zero-coverage on the 12 mediasoup transport/producer/consumer
 * socket.io handlers (get-router-capabilities, create-transport,
 * connect-transport, produce, consume, get-producers, producer-stats,
 * consumer-stats, pause-producer, resume-producer, pause-consumer,
 * resume-consumer). Sibling of hub#1450 (callEvents) and hub#1455
 * (roomEvents) — together they form the full socket.io surface beneath
 * the hangout/call flow consumed by websocket-gateway and the legacy
 * pre-WHIP mediasoup-client / web-broadcast-shim path.
 *
 * Run: node --test test/websocket/webrtcEvents.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const factory = require('../../src/websocket/events/webrtcEvents');
const metrics = require('../../src/observability/metrics');

// ── helpers ────────────────────────────────────────────────────────────────

// SFU fingerprint used in transport stubs (audit F10)
const SFU_FP = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const SFU_DTLS_P = { fingerprints: [{ algorithm: 'sha-256', value: SFU_FP }], role: 'auto' };
const SFU_DTLS_C = { fingerprints: [{ algorithm: 'sha-256', value: SFU_FP }], role: 'auto' };
const CLIENT_FP  = '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';
const CLIENT_DTLS = { fingerprints: [{ algorithm: 'sha-256', value: CLIENT_FP }], role: 'client' };

function mkSocket(id) {
  const emitted = [];
  const toCalls = [];
  return {
    id: id || 's-1',
    emitted,
    toCalls,
    emit(ev, p) { emitted.push({ ev, p }); },
    to(ch) {
      return { emit: (ev, p) => { toCalls.push({ ch, ev, p }); } };
    },
  };
}

function mkTransportMgr(over = {}) {
  return {
    createProducerTransport: async () => ({
      id: 't-prod',
      iceParameters: { i: 'p' },
      iceCandidates: [{ c: 1 }],
      dtlsParameters: SFU_DTLS_P,
    }),
    createConsumerTransport: async () => ({
      id: 't-cons',
      iceParameters: { i: 'c' },
      iceCandidates: [{ c: 2 }],
      dtlsParameters: SFU_DTLS_C,
    }),
    connectTransport: async () => undefined,
    createProducer: async () => ({ id: 'p-1' }),
    createConsumer: async () => ({
      id: 'c-1',
      kind: 'video',
      rtpParameters: { codecs: [] },
      type: 'simple',
      producerPaused: false,
    }),
    canConsume: () => true,
    // getTransport is called by the fingerprint-echo guard in connect-transport
    getTransport: () => ({ dtlsParameters: SFU_DTLS_P }),
    getProducer: () => ({
      pause: async () => undefined,
      resume: async () => undefined,
      getStats: async () => [{ type: 'outbound-rtp' }],
    }),
    getConsumer: () => ({
      pause: async () => undefined,
      resume: async () => undefined,
      getStats: async () => [{ type: 'inbound-rtp' }],
    }),
    ...over,
  };
}

function mkRoomMgr(over = {}) {
  return {
    getRoomRouterId: () => 'router-1',
    addTransportToParticipant: async () => true,
    addProducerToParticipant: async () => true,
    addConsumerToParticipant: async () => true,
    getRoomProducers: async () => [
      { id: 'p-other', participantId: 'bob', kind: 'video', rtpParameters: { x: 1 } },
      { id: 'p-self',  participantId: 'alice', kind: 'audio', rtpParameters: { x: 2 } },
    ],
    ...over,
  };
}

function mkRouterMgr(over = {}) {
  return {
    getRouter: () => ({ rtpCapabilities: { codecs: ['opus-room'] } }),
    ...over,
  };
}

function mkPeerMgr(over = {}) {
  const calls = { addTransportToPeer: [], addProducerToPeer: [], addConsumerToPeer: [] };
  return {
    calls,
    addTransportToPeer(sid, tid) { calls.addTransportToPeer.push({ sid, tid }); },
    addProducerToPeer(sid, pid) { calls.addProducerToPeer.push({ sid, pid }); },
    addConsumerToPeer(sid, cid) { calls.addConsumerToPeer.push({ sid, cid }); },
    ...over,
  };
}

function mkFactory(over = {}) {
  const tm = over.tm || mkTransportMgr();
  const rm = over.rm || mkRoomMgr();
  const rtm = over.rtm || mkRouterMgr();
  const router = over.router || { rtpCapabilities: { codecs: ['opus-default'] } };
  const pm = over.pm || mkPeerMgr();
  return { handlers: factory(tm, rm, rtm, router, pm, {}), tm, rm, rtm, router, pm };
}

// ── factory smoke ──────────────────────────────────────────────────────────

describe('webrtcEvents factory', () => {
  it('returns all 12 expected handlers', () => {
    const { handlers } = mkFactory();
    const expected = [
      'get-router-capabilities',
      'create-transport',
      'connect-transport',
      'produce',
      'consume',
      'get-producers',
      'producer-stats',
      'consumer-stats',
      'pause-producer',
      'resume-producer',
      'pause-consumer',
      'resume-consumer',
    ];
    for (const k of expected) {
      assert.equal(typeof handlers[k], 'function', `missing ${k}`);
    }
  });
});

// ── get-router-capabilities ────────────────────────────────────────────────

describe('get-router-capabilities', () => {
  it('no roomId: returns default router rtpCapabilities', () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    let cb = null;
    handlers['get-router-capabilities'](sock, {}, (r) => { cb = r; });
    assert.deepEqual(cb, { rtpCapabilities: { codecs: ['opus-default'] } });
  });

  it('roomId + room has mapped routerId + getRouter returns roomRouter: uses room rtpCapabilities', () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    let cb = null;
    handlers['get-router-capabilities'](sock, { roomId: 'r1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { rtpCapabilities: { codecs: ['opus-room'] } });
  });

  it('roomId + getRouter returns null: falls back to default router rtpCapabilities', () => {
    const { handlers } = mkFactory({ rtm: { getRouter: () => null } });
    const sock = mkSocket();
    let cb = null;
    handlers['get-router-capabilities'](sock, { roomId: 'r1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { rtpCapabilities: { codecs: ['opus-default'] } });
  });

  it('roomId + getRoomRouterId returns null: falls back to default router rtpCapabilities', () => {
    const { handlers } = mkFactory({ rm: { getRoomRouterId: () => null } });
    const sock = mkSocket();
    let cb = null;
    handlers['get-router-capabilities'](sock, { roomId: 'r1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { rtpCapabilities: { codecs: ['opus-default'] } });
  });

  it('error → callback({ error })', () => {
    const { handlers } = mkFactory({ rm: { getRoomRouterId: () => { throw new Error('boom'); } } });
    const sock = mkSocket();
    let cb = null;
    handlers['get-router-capabilities'](sock, { roomId: 'r1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'boom');
  });
});

// ── create-transport ───────────────────────────────────────────────────────

describe('create-transport', () => {
  it('type=producer: calls createProducerTransport and addTransportToPeer', async () => {
    const { handlers, pm } = mkFactory();
    const sock = mkSocket('s-alice');
    let cb = null;
    await handlers['create-transport'](sock, { type: 'producer' }, (r) => { cb = r; });
    assert.equal(cb.id, 't-prod');
    assert.deepEqual(cb.iceParameters, { i: 'p' });
    assert.deepEqual(cb.iceCandidates, [{ c: 1 }]);
    // Audit F10: both sfuDtlsParameters (new) and dtlsParameters (legacy back-compat) must be present
    assert.deepEqual(cb.sfuDtlsParameters, SFU_DTLS_P, 'sfuDtlsParameters must be set');
    assert.deepEqual(cb.dtlsParameters, SFU_DTLS_P, 'dtlsParameters (legacy) must be set');
    assert.deepEqual(pm.calls.addTransportToPeer, [{ sid: 's-alice', tid: 't-prod' }]);
  });

  it('type=consumer: calls createConsumerTransport', async () => {
    const { handlers, pm } = mkFactory();
    const sock = mkSocket('s-bob');
    let cb = null;
    await handlers['create-transport'](sock, { type: 'consumer' }, (r) => { cb = r; });
    assert.equal(cb.id, 't-cons');
    assert.deepEqual(pm.calls.addTransportToPeer, [{ sid: 's-bob', tid: 't-cons' }]);
  });

  it('with roomId+participantId: also calls addTransportToParticipant with transportType', async () => {
    let assoc = null;
    const { handlers } = mkFactory({ rm: mkRoomMgr({
      addTransportToParticipant: async (rid, pid, tid, ttype) => { assoc = { rid, pid, tid, ttype }; },
    }) });
    const sock = mkSocket();
    await handlers['create-transport'](sock, { type: 'producer', roomId: 'r1', participantId: 'alice' }, () => {});
    assert.deepEqual(assoc, { rid: 'r1', pid: 'alice', tid: 't-prod', ttype: 'producer' });
  });

  it('without roomId+participantId: skips addTransportToParticipant', async () => {
    let called = false;
    const { handlers } = mkFactory({ rm: mkRoomMgr({
      addTransportToParticipant: async () => { called = true; },
    }) });
    const sock = mkSocket();
    await handlers['create-transport'](sock, { type: 'producer' }, () => {});
    assert.equal(called, false);
  });

  it('error → callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      createProducerTransport: async () => { throw new Error('no-worker'); },
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['create-transport'](sock, { type: 'producer' }, (r) => { cb = r; });
    assert.equal(cb.error, 'no-worker');
  });
});

// ── connect-transport ──────────────────────────────────────────────────────

describe('connect-transport', () => {
  it('happy: callback({ success: true }) after connectTransport resolves with client fingerprint', async () => {
    let connected = null;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      connectTransport: async (tid, dtls) => { connected = { tid, dtls }; },
      getTransport: () => ({ dtlsParameters: SFU_DTLS_P }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['connect-transport'](sock, { transportId: 't-1', dtlsParameters: CLIENT_DTLS }, (r) => { cb = r; });
    assert.deepEqual(cb, { success: true });
    assert.deepEqual(connected, { tid: 't-1', dtls: CLIENT_DTLS });
  });

  it('error → callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      connectTransport: async () => { throw new Error('dtls-fail'); },
      getTransport: () => null,
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['connect-transport'](sock, { transportId: 't-1', dtlsParameters: {} }, (r) => { cb = r; });
    assert.equal(cb.error, 'dtls-fail');
  });

  it('fingerprint-echo guard: rejects when caller echoes SFU fingerprint + increments metric', async () => {
    let connected = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      connectTransport: async () => { connected = true; },
      getTransport: () => ({ dtlsParameters: SFU_DTLS_P }),
    }) });
    // Snapshot the counter before the call
    const before = await metrics.counters.dtlsFingerprintEcho.get();
    const beforeVal = (before.values.find(v => v.labels.source === 'webrtcEvents') || { value: 0 }).value;

    const sock = mkSocket();
    let cb = null;
    // Suppress the console.error the handler emits
    const origErr = console.error; console.error = () => {};
    await handlers['connect-transport'](sock, { transportId: 't-1', dtlsParameters: SFU_DTLS_P }, (r) => { cb = r; });
    console.error = origErr;

    assert.equal(connected, false, 'connectTransport must NOT be called on echo');
    assert.ok(cb.error, 'callback must receive error');
    assert.ok(cb.error.includes('sfuDtlsParameters'), 'error message must name sfuDtlsParameters');

    const after = await metrics.counters.dtlsFingerprintEcho.get();
    const afterVal = (after.values.find(v => v.labels.source === 'webrtcEvents') || { value: 0 }).value;
    assert.equal(afterVal, beforeVal + 1, 'lvs_dtls_fingerprint_echo_total{source=webrtcEvents} must increment by 1');
  });

  it('fingerprint-echo guard: passes through when fingerprints differ (real client shape)', async () => {
    let connected = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      connectTransport: async () => { connected = true; },
      getTransport: () => ({ dtlsParameters: SFU_DTLS_P }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['connect-transport'](sock, { transportId: 't-1', dtlsParameters: CLIENT_DTLS }, (r) => { cb = r; });
    assert.equal(connected, true, 'connectTransport must be called when fingerprints differ');
    assert.deepEqual(cb, { success: true });
  });

  it('fingerprint-echo guard: no-ops when getTransport returns null', async () => {
    let connected = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      connectTransport: async () => { connected = true; },
      getTransport: () => null,
    }) });
    const sock = mkSocket();
    let cb = null;
    // Guard cannot compare fingerprints without a transport object — must pass through
    await handlers['connect-transport'](sock, { transportId: 't-1', dtlsParameters: SFU_DTLS_P }, (r) => { cb = r; });
    assert.equal(connected, true);
    assert.deepEqual(cb, { success: true });
  });
});

// ── produce ────────────────────────────────────────────────────────────────

describe('produce', () => {
  it('with roomId+participantId: creates producer, peer-associates, room-associates, fans out new-producer', async () => {
    let roomCall = null;
    const { handlers, pm } = mkFactory({ rm: mkRoomMgr({
      addProducerToParticipant: async (rid, pid, prid, opts) => { roomCall = { rid, pid, prid, opts }; },
    }) });
    const sock = mkSocket('s-a');
    let cb = null;
    await handlers['produce'](sock, {
      transportId: 't-1',
      kind: 'video',
      rtpParameters: { x: 1 },
      roomId: 'r1',
      participantId: 'alice',
    }, (r) => { cb = r; });
    assert.deepEqual(cb, { id: 'p-1' });
    assert.deepEqual(pm.calls.addProducerToPeer, [{ sid: 's-a', pid: 'p-1' }]);
    assert.deepEqual(roomCall, { rid: 'r1', pid: 'alice', prid: 'p-1', opts: { kind: 'video' } });
    assert.equal(sock.toCalls[0].ch, 'room:r1');
    assert.equal(sock.toCalls[0].ev, 'new-producer');
    assert.deepEqual(sock.toCalls[0].p, { producerId: 'p-1', participantId: 'alice', kind: 'video' });
  });

  it('without roomId+participantId: skips room association and fan-out', async () => {
    let roomCalled = false;
    const { handlers } = mkFactory({ rm: mkRoomMgr({
      addProducerToParticipant: async () => { roomCalled = true; },
    }) });
    const sock = mkSocket();
    await handlers['produce'](sock, { transportId: 't-1', kind: 'audio', rtpParameters: {} }, () => {});
    assert.equal(roomCalled, false);
    assert.equal(sock.toCalls.length, 0);
  });

  it('error → callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      createProducer: async () => { throw new Error('codec-mismatch'); },
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['produce'](sock, { transportId: 't-1', kind: 'video', rtpParameters: {} }, (r) => { cb = r; });
    assert.equal(cb.error, 'codec-mismatch');
  });
});

// ── consume ────────────────────────────────────────────────────────────────

describe('consume', () => {
  it('canConsume true + room: createConsumer paused:true, addConsumerToPeer, addConsumerToParticipant', async () => {
    let consumerArgs = null;
    let roomCall = null;
    const { handlers, pm } = mkFactory({
      tm: mkTransportMgr({
        createConsumer: async (tid, opts) => {
          consumerArgs = { tid, opts };
          return { id: 'c-1', kind: 'video', rtpParameters: { r: 1 }, type: 'pipe', producerPaused: true };
        },
      }),
      rm: mkRoomMgr({
        addConsumerToParticipant: async (rid, pid, cid, opts) => { roomCall = { rid, pid, cid, opts }; },
      }),
    });
    const sock = mkSocket('s-b');
    let cb = null;
    await handlers['consume'](sock, {
      transportId: 't-1',
      producerId: 'p-99',
      rtpCapabilities: { caps: 1 },
      roomId: 'r1',
      participantId: 'bob',
    }, (r) => { cb = r; });
    assert.equal(consumerArgs.tid, 't-1');
    assert.equal(consumerArgs.opts.producerId, 'p-99');
    assert.equal(consumerArgs.opts.paused, true);
    assert.deepEqual(pm.calls.addConsumerToPeer, [{ sid: 's-b', cid: 'c-1' }]);
    assert.deepEqual(roomCall, { rid: 'r1', pid: 'bob', cid: 'c-1', opts: { producerId: 'p-99', kind: 'video' } });
    assert.deepEqual(cb, {
      id: 'c-1',
      producerId: 'p-99',
      kind: 'video',
      rtpParameters: { r: 1 },
      type: 'pipe',
      producerPaused: true,
    });
  });

  it('canConsume true + no roomId/participantId: skips room association', async () => {
    let roomCalled = false;
    const { handlers } = mkFactory({ rm: mkRoomMgr({
      addConsumerToParticipant: async () => { roomCalled = true; },
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['consume'](sock, { transportId: 't-1', producerId: 'p-1', rtpCapabilities: {} }, (r) => { cb = r; });
    assert.equal(roomCalled, false);
    assert.equal(cb.id, 'c-1');
  });

  it('canConsume false: callback({ error: "Cannot consume with given rtpCapabilities" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ canConsume: () => false }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['consume'](sock, { transportId: 't-1', producerId: 'p-1', rtpCapabilities: {} }, (r) => { cb = r; });
    assert.equal(cb.error, 'Cannot consume with given rtpCapabilities');
  });

  it('error from createConsumer → callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      createConsumer: async () => { throw new Error('mismatch'); },
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['consume'](sock, { transportId: 't-1', producerId: 'p-1', rtpCapabilities: {} }, (r) => { cb = r; });
    assert.equal(cb.error, 'mismatch');
  });
});

// ── get-producers (uses socket.emit, not callback) ─────────────────────────

describe('get-producers', () => {
  it('no data: emits producers with roomId:null, producers:[]', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    await handlers['get-producers'](sock, undefined);
    assert.equal(sock.emitted[0].ev, 'producers');
    assert.deepEqual(sock.emitted[0].p, { roomId: null, producers: [] });
  });

  it('no roomId: emits producers with roomId:null, producers:[]', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    await handlers['get-producers'](sock, { participantId: 'alice' });
    assert.equal(sock.emitted[0].ev, 'producers');
    assert.deepEqual(sock.emitted[0].p, { roomId: null, producers: [] });
  });

  it('happy: filters out self-participant, maps {id, participantId, kind, rtpParameters}', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    await handlers['get-producers'](sock, { roomId: 'r1', participantId: 'alice' });
    assert.equal(sock.emitted[0].ev, 'producers');
    assert.equal(sock.emitted[0].p.roomId, 'r1');
    assert.deepEqual(sock.emitted[0].p.producers, [
      { id: 'p-other', participantId: 'bob', kind: 'video', rtpParameters: { x: 1 } },
    ]);
  });

  it('error → emits error to socket', async () => {
    const { handlers } = mkFactory({ rm: mkRoomMgr({
      getRoomProducers: async () => { throw new Error('idx-fail'); },
    }) });
    const sock = mkSocket();
    await handlers['get-producers'](sock, { roomId: 'r1' });
    const err = sock.emitted.find(x => x.ev === 'error');
    assert.equal(err.p.message, 'idx-fail');
  });
});

// ── producer-stats ─────────────────────────────────────────────────────────

describe('producer-stats', () => {
  it('found: callback({ stats })', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    let cb = null;
    await handlers['producer-stats'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { stats: [{ type: 'outbound-rtp' }] });
  });

  it('not found: callback({ error: "Producer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getProducer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['producer-stats'](sock, { producerId: 'p-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Producer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getProducer: () => ({ getStats: async () => { throw new Error('stats-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['producer-stats'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'stats-fail');
  });
});

// ── consumer-stats ─────────────────────────────────────────────────────────

describe('consumer-stats', () => {
  it('found: callback({ stats })', async () => {
    const { handlers } = mkFactory();
    const sock = mkSocket();
    let cb = null;
    await handlers['consumer-stats'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { stats: [{ type: 'inbound-rtp' }] });
  });

  it('not found: callback({ error: "Consumer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getConsumer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['consumer-stats'](sock, { consumerId: 'c-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Consumer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getConsumer: () => ({ getStats: async () => { throw new Error('cs-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['consumer-stats'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'cs-fail');
  });
});

// ── pause-producer / resume-producer ───────────────────────────────────────

describe('pause-producer', () => {
  it('found: callback({ success: true })', async () => {
    let paused = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getProducer: () => ({ pause: async () => { paused = true; } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-producer'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { success: true });
    assert.equal(paused, true);
  });

  it('not found: callback({ error: "Producer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getProducer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-producer'](sock, { producerId: 'p-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Producer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getProducer: () => ({ pause: async () => { throw new Error('pause-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-producer'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'pause-fail');
  });
});

describe('resume-producer', () => {
  it('found: callback({ success: true })', async () => {
    let resumed = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getProducer: () => ({ resume: async () => { resumed = true; } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-producer'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { success: true });
    assert.equal(resumed, true);
  });

  it('not found: callback({ error: "Producer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getProducer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-producer'](sock, { producerId: 'p-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Producer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getProducer: () => ({ resume: async () => { throw new Error('resume-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-producer'](sock, { producerId: 'p-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'resume-fail');
  });
});

// ── pause-consumer / resume-consumer ───────────────────────────────────────

describe('pause-consumer', () => {
  it('found: callback({ success: true })', async () => {
    let paused = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getConsumer: () => ({ pause: async () => { paused = true; } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-consumer'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { success: true });
    assert.equal(paused, true);
  });

  it('not found: callback({ error: "Consumer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getConsumer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-consumer'](sock, { consumerId: 'c-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Consumer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getConsumer: () => ({ pause: async () => { throw new Error('pc-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['pause-consumer'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'pc-fail');
  });
});

describe('resume-consumer', () => {
  it('found: callback({ success: true })', async () => {
    let resumed = false;
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getConsumer: () => ({ resume: async () => { resumed = true; } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-consumer'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.deepEqual(cb, { success: true });
    assert.equal(resumed, true);
  });

  it('not found: callback({ error: "Consumer not found" })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({ getConsumer: () => null }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-consumer'](sock, { consumerId: 'c-x' }, (r) => { cb = r; });
    assert.equal(cb.error, 'Consumer not found');
  });

  it('error: callback({ error })', async () => {
    const { handlers } = mkFactory({ tm: mkTransportMgr({
      getConsumer: () => ({ resume: async () => { throw new Error('rc-fail'); } }),
    }) });
    const sock = mkSocket();
    let cb = null;
    await handlers['resume-consumer'](sock, { consumerId: 'c-1' }, (r) => { cb = r; });
    assert.equal(cb.error, 'rc-fail');
  });
});
