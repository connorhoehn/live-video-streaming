/**
 * Unit-level tests for src/api/channels/transports.js (hub#1439).
 *
 * Closes the zero-coverage gap on the non-WHIP/WHEP mediasoup transport
 * router mounted under /api/channels/:arn/*. Surfaces under test:
 *
 *   1. ensureRoomParticipant — auto-creates room on miss, idempotently
 *      inserts participant entry with empty Maps + metadata.
 *   2. GET /rtpCapabilities — returns router.rtpCapabilities.
 *   3. GET /producers — enumerates participants × producers across the
 *      room, serializes the wire-shape {id, kind, participantId, isPiped,
 *      sourceNode} the client UI depends on.
 *   4. POST /transports — role-dispatched create with producer-side bearer
 *      auth (allowStreamKey + allowJwt + requireRole='publisher'), default
 *      role 'consumer', participantId default `anon-${Date.now()}-${rand}`.
 *   5. POST /transports/:tid/connect — DTLS connect delegation.
 *   6. POST /transports/:tid/produce — producer create + 4 optional fan-out
 *      wirings (mesh, streamEventsHub, recording auto-start, thumbnail
 *      auto-start, webhook). Observer-close → producer.removed + stream.ended.
 *   7. POST /transports/:tid/consume — canConsume gate + createConsumer.
 *
 * Auth (channel-scoped token, transport/producer must belong to :arn) is
 * covered over HTTP in test/api/legacy-surface-auth.test.js.
 *
 * Run: node --test test/api/channels/transports-unit.test.js
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

// Every route but GET /rtpCapabilities now needs a credential scoped to the
// channel; requests carry the admin token by default (the arn wildcard), and
// the auth-specific tests pass their own headers.
const UNIT_ADMIN = 'transports-unit-admin';
process.env.ADMIN_TOKEN = UNIT_ADMIN;

const transportsFactory = require('../../../src/api/channels/transports');
const { _internal } = require('../../../src/api/channels/transports');
const { ensureRoomParticipant } = _internal;

// ── Test helpers ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  return res;
}

function makeReq({ params = {}, body = {}, query = {}, headers = { authorization: `Bearer ${UNIT_ADMIN}` } } = {}) {
  return { params, body, query, headers };
}

// Walk the express router stack to find the handler chain for a path+method.
// Returns the array of `handle` functions in registration order so the test
// can drive them with a stub `next` to confirm chain progression.
function findRoute(router, method, path) {
  for (const layer of router.stack) {
    if (!layer.route) continue;
    if (layer.route.path !== path) continue;
    const m = method.toLowerCase();
    if (!layer.route.methods[m]) continue;
    return layer.route.stack.map(s => s.handle);
  }
  throw new Error(`route not found: ${method} ${path}`);
}

async function runRoute(router, method, path, req, res) {
  const handlers = findRoute(router, method, path);
  let idx = 0;
  const next = (err) => {
    if (err) throw err;
    const h = handlers[idx++];
    if (!h) return;
    return h(req, res, next);
  };
  await next();
}

// ── Default dependency stubs ──────────────────────────────────────────────────

function makeDeps(overrides = {}) {
  const rooms = new Map();
  const roomManager = {
    getRoom(arn) { return rooms.get(arn) || null; },
    async createRoom({ roomId }) {
      const room = { roomId, participants: new Map() };
      rooms.set(roomId, room);
      return room;
    },
    async addProducerToParticipant() { /* default no-op */ },
    _rooms: rooms,
  };

  // Bare-bones transportManager. Tests override individual methods on
  // the returned deps before invoking handlers.
  const transportManager = {
    async createProducerTransport() {
      return {
        id: 't-prod-1',
        iceParameters: { uf: 'x', pw: 'y' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto' },
      };
    },
    async createConsumerTransport() {
      return {
        id: 't-cons-1',
        iceParameters: { uf: 'x', pw: 'y' },
        iceCandidates: [],
        dtlsParameters: { role: 'auto' },
      };
    },
    async connectTransport() { return; },
    async createProducer(_tid, { kind }) {
      const observer = new EventEmitter();
      const producer = { id: 'p-1', kind, observer };
      return producer;
    },
    getProducer(id) {
      // Default: returns the same shape the test will assert against;
      // observer used for fan-out / event hooks.
      const observer = new EventEmitter();
      return { id, kind: 'video', observer };
    },
    // The produce route recovers participantId from the transport when the
    // request body omits it. Default to "unknown transport" so the existing
    // no-participantId cases still see it absent; tests that exercise the
    // fallback override this.
    // Known to arn:x with no participantId; tests that need one override.
    getTransport() { return { roomId: 'arn:x' }; },
    canConsume() { return true; },
    async createConsumer() {
      return {
        id: 'c-1',
        kind: 'video',
        rtpParameters: { codecs: [] },
        type: 'simple',
      };
    },
  };

  const router = { rtpCapabilities: { codecs: [{ mimeType: 'video/VP8' }] } };

  const channelStore = {
    async resolveByKey() { return null; },
    async get() { return null; },
  };

  return {
    router,
    transportManager,
    roomManager,
    meshPipeManager: null,
    channelStore,
    webhookDispatcher: null,
    streamEventsHub: null,
    ...overrides,
  };
}

// consume only serves a producer that belongs to the channel.
function withProducer(deps, arn, producerId) {
  deps.roomManager._rooms.set(arn, {
    roomId: arn,
    participants: new Map([['pub', { id: 'pub', producers: new Map([[producerId, { kind: 'video' }]]) }]]),
  });
}

// ── ensureRoomParticipant ─────────────────────────────────────────────────────

describe('ensureRoomParticipant', () => {
  it('creates the room when roomManager.getRoom returns null', async () => {
    let created = null;
    const rm = {
      getRoom() { return null; },
      async createRoom({ roomId }) {
        created = { roomId, participants: new Map() };
        return created;
      },
    };
    const room = await ensureRoomParticipant(rm, 'arn:x', 'p1');
    assert.equal(created.roomId, 'arn:x');
    assert.equal(room, created);
    assert.equal(room.participants.has('p1'), true);
  });

  it('inserts a new participant with empty Maps + metadata', async () => {
    const room = { participants: new Map() };
    const rm = { getRoom() { return room; } };
    await ensureRoomParticipant(rm, 'arn:x', 'p1');
    const p = room.participants.get('p1');
    assert.equal(p.id, 'p1');
    assert.ok(p.transports instanceof Map);
    assert.ok(p.producers instanceof Map);
    assert.ok(p.consumers instanceof Map);
    assert.deepEqual(p.metadata, {});
    assert.equal(p.transports.size, 0);
    assert.equal(p.producers.size, 0);
    assert.equal(p.consumers.size, 0);
  });

  it('is idempotent — does NOT clobber an existing participant', async () => {
    const room = { participants: new Map() };
    const existing = {
      id: 'p1',
      transports: new Map([['t1', { id: 't1' }]]),
      producers: new Map([['pr1', { id: 'pr1' }]]),
      consumers: new Map(),
      metadata: { displayName: 'Alice' },
    };
    room.participants.set('p1', existing);
    const rm = { getRoom() { return room; } };
    await ensureRoomParticipant(rm, 'arn:x', 'p1');
    assert.equal(room.participants.get('p1'), existing);
    assert.equal(room.participants.get('p1').producers.size, 1);
    assert.equal(room.participants.get('p1').metadata.displayName, 'Alice');
  });

  it('returns the room object on every call', async () => {
    const room = { participants: new Map() };
    const rm = { getRoom() { return room; } };
    const r1 = await ensureRoomParticipant(rm, 'arn:x', 'p1');
    const r2 = await ensureRoomParticipant(rm, 'arn:x', 'p2');
    assert.equal(r1, room);
    assert.equal(r2, room);
    assert.equal(room.participants.size, 2);
  });
});

// ── GET /rtpCapabilities ──────────────────────────────────────────────────────

describe('GET /rtpCapabilities', () => {
  it('returns router.rtpCapabilities as JSON', async () => {
    const deps = makeDeps();
    const router = transportsFactory(deps);
    const req = makeReq();
    const res = makeRes();
    await runRoute(router, 'GET', '/rtpCapabilities', req, res);
    assert.deepEqual(res.body, deps.router.rtpCapabilities);
  });
});

// ── GET /producers ────────────────────────────────────────────────────────────

describe('GET /producers', () => {
  it('returns [] when the room does not exist', async () => {
    const deps = makeDeps();
    const router = transportsFactory(deps);
    const req = makeReq({ params: { arn: encodeURIComponent('arn:none') } });
    const res = makeRes();
    await runRoute(router, 'GET', '/producers', req, res);
    assert.deepEqual(res.body, []);
  });

  it('returns [] when the room has no participants', async () => {
    const deps = makeDeps();
    deps.roomManager._rooms.set('arn:x', { participants: new Map() });
    const router = transportsFactory(deps);
    const req = makeReq({ params: { arn: encodeURIComponent('arn:x') } });
    const res = makeRes();
    await runRoute(router, 'GET', '/producers', req, res);
    assert.deepEqual(res.body, []);
  });

  it('enumerates multi-participant × multi-producer with the wire shape', async () => {
    const deps = makeDeps();
    const room = { participants: new Map() };
    room.participants.set('part-a', {
      id: 'part-a',
      producers: new Map([
        ['pa-vid', { id: 'pa-vid', kind: 'video', isPiped: false, sourceNode: null }],
        ['pa-aud', { id: 'pa-aud', kind: 'audio', isPiped: true, sourceNode: 'node-2' }],
      ]),
    });
    room.participants.set('part-b', {
      id: 'part-b',
      producers: new Map([
        ['pb-vid', { id: 'pb-vid', kind: 'video' /* isPiped + sourceNode missing — exercise default branches */ }],
      ]),
    });
    deps.roomManager._rooms.set('arn:x', room);

    const router = transportsFactory(deps);
    const req = makeReq({ params: { arn: encodeURIComponent('arn:x') } });
    const res = makeRes();
    await runRoute(router, 'GET', '/producers', req, res);

    assert.equal(Array.isArray(res.body), true);
    assert.equal(res.body.length, 3);
    const byId = Object.fromEntries(res.body.map(p => [p.id, p]));
    assert.deepEqual(byId['pa-vid'], { id: 'pa-vid', kind: 'video', participantId: 'part-a', isPiped: false, sourceNode: null });
    assert.deepEqual(byId['pa-aud'], { id: 'pa-aud', kind: 'audio', participantId: 'part-a', isPiped: true, sourceNode: 'node-2' });
    // Missing isPiped → coerced to false; missing sourceNode → null.
    assert.deepEqual(byId['pb-vid'], { id: 'pb-vid', kind: 'video', participantId: 'part-b', isPiped: false, sourceNode: null });
  });
});

// ── POST /transports ──────────────────────────────────────────────────────────

describe('POST /transports', () => {
  it('default role is consumer (any channel-scoped token, calls createConsumerTransport)', async () => {
    const deps = makeDeps();
    let consumerCalled = false;
    deps.transportManager.createConsumerTransport = async ({ roomId, participantId }) => {
      consumerCalled = true;
      assert.equal(roomId, 'arn:x');
      assert.equal(participantId, 'p1');
      return { id: 't-c', iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: encodeURIComponent('arn:x') },
      body: { participantId: 'p1' },
      query: {},
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports', req, res);
    assert.equal(consumerCalled, true);
    assert.equal(res.body.role, 'consumer');
    assert.equal(res.body.id, 't-c');
    assert.equal(res.body.participantId, 'p1');
  });

  it('role=producer with valid streamKey passes auth and calls createProducerTransport', async () => {
    const deps = makeDeps();
    deps.channelStore.resolveByKey = async (tok) => {
      if (tok === 'goodkey') return { arn: 'arn:x', role: 'publisher' };
      return null;
    };
    let producerCalled = false;
    deps.transportManager.createProducerTransport = async ({ roomId, participantId }) => {
      producerCalled = true;
      assert.equal(roomId, 'arn:x');
      assert.equal(participantId, 'p1');
      return { id: 't-p', iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: encodeURIComponent('arn:x') },
      body: { role: 'producer', participantId: 'p1' },
      headers: { authorization: 'Bearer goodkey' },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports', req, res);
    assert.equal(producerCalled, true);
    assert.equal(res.body.role, 'producer');
    assert.equal(res.body.id, 't-p');
  });

  it('role=producer without bearer → 401, createProducerTransport NOT called', async () => {
    const deps = makeDeps();
    let producerCalled = false;
    deps.transportManager.createProducerTransport = async () => { producerCalled = true; };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: encodeURIComponent('arn:x') },
      body: { role: 'producer', participantId: 'p1' },
      headers: {},
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports', req, res);
    assert.equal(res.statusCode, 401);
    assert.match(res.body.error, /bearer/i);
    assert.equal(producerCalled, false);
  });

  it('participantId defaults to anon-* when not provided', async () => {
    const deps = makeDeps();
    let seenPid = null;
    deps.transportManager.createConsumerTransport = async ({ participantId }) => {
      seenPid = participantId;
      return { id: 't-c', iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: encodeURIComponent('arn:x') },
      body: {},
      query: {},
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports', req, res);
    assert.match(seenPid, /^anon-\d+-\d+$/);
    assert.equal(res.body.participantId, seenPid);
  });

  it('returns 500 with error message when transportManager throws', async () => {
    const deps = makeDeps();
    deps.transportManager.createConsumerTransport = async () => {
      throw new Error('boom');
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: encodeURIComponent('arn:x') },
      body: { participantId: 'p1' },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports', req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'boom');
  });
});

// ── POST /transports/:tid/connect ─────────────────────────────────────────────

describe('POST /transports/:tid/connect', () => {
  it('delegates dtls connect and returns {ok:true} on success', async () => {
    const deps = makeDeps();
    let seen = null;
    deps.transportManager.connectTransport = async (tid, dtls) => {
      seen = { tid, dtls };
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: 'arn:x', tid: 't-1' },
      body: { dtlsParameters: { role: 'client' } },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/connect', req, res);
    assert.deepEqual(seen, { tid: 't-1', dtls: { role: 'client' } });
    assert.deepEqual(res.body, { ok: true });
  });

  it('returns 500 with error message when connect throws', async () => {
    const deps = makeDeps();
    deps.transportManager.connectTransport = async () => { throw new Error('bad-dtls'); };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: 'arn:x', tid: 't-1' },
      body: { dtlsParameters: {} },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/connect', req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'bad-dtls');
  });
});

// ── POST /transports/:tid/produce ─────────────────────────────────────────────

describe('POST /transports/:tid/produce', () => {
  // Always-auth: the produce route stacks bearerAuth middleware first. Tests
  // here exercise the wire-up AFTER auth passes, so seed channelStore +
  // headers in every makeReq.
  function authedReq(body) {
    return makeReq({
      params: { arn: encodeURIComponent('arn:x'), tid: 't-1' },
      body,
      headers: { authorization: 'Bearer goodkey' },
    });
  }

  function authedDeps(extras = {}) {
    const deps = makeDeps(extras);
    deps.channelStore.resolveByKey = async (tok) =>
      tok === 'goodkey' ? { arn: 'arn:x', role: 'publisher' } : null;
    return deps;
  }

  it('happy path returns {id, kind} after producer create', async () => {
    const deps = authedDeps();
    deps.transportManager.createProducer = async (_tid, { kind }) => {
      return { id: 'prod-99', kind, observer: new EventEmitter() };
    };
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {}, participantId: 'p1' });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/produce', req, res);
    assert.deepEqual(res.body, { id: 'prod-99', kind: 'video' });
  });

  it('calls roomManager.addProducerToParticipant when participantId is present', async () => {
    const deps = authedDeps();
    const calls = [];
    deps.roomManager.addProducerToParticipant = async (arn, pid, prodId, opts) => {
      calls.push({ arn, pid, prodId, opts });
    };
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'audio', observer: new EventEmitter() });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'audio', rtpParameters: {}, participantId: 'p1' });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { arn: 'arn:x', pid: 'p1', prodId: 'prod-1', opts: { kind: 'audio' } });
  });

  it('does NOT call addProducerToParticipant when participantId is absent', async () => {
    const deps = authedDeps();
    let called = false;
    deps.roomManager.addProducerToParticipant = async () => { called = true; };
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer: new EventEmitter() });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {} });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());
    assert.equal(called, false);
  });

  // ── participantId recovery from the transport ───────────────────────────
  //
  // The produce body used to be the ONLY source of participantId: it was
  // destructured straight off req.body with no fallback, so a client that
  // omitted it (the WHIP path never does — it defaults to `whip-<ts>`) got
  // stream.started / stream.ended / producer.added / producer.removed with
  // no participant at all, and roomManager was never told the producer
  // belonged to anyone.
  //
  // The fallback is the TRANSPORT's participantId, not a freshly-minted id:
  // POST /transports already resolved one (defaulting to `anon-…`) and
  // returned it to this same caller. Minting per-request the way WHIP does
  // would be wrong here because this route is called once per TRACK — a
  // peer's audio and video would land under two different participants.

  it('recovers participantId from the transport when the body omits it', async () => {
    const deps = authedDeps();
    const roomCalls = [];
    const events = [];
    const webhookEvents = [];
    deps.roomManager.addProducerToParticipant = async (arn, pid, prodId, opts) => {
      roomCalls.push({ arn, pid, prodId, opts });
    };
    deps.streamEventsHub = { emit(arn, name, payload) { events.push({ name, payload }); } };
    deps.webhookDispatcher = {
      emit(arn, name, payload) { webhookEvents.push({ name, payload }); return Promise.resolve(); },
    };
    deps.transportManager.getTransport = (tid) => (
      tid === 't-1' ? { participantId: 'anon-1757000000000-42', roomId: 'arn:x' } : null
    );
    const observer = new EventEmitter();
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'audio', observer });
    deps.transportManager.getProducer = (id) => ({ id, kind: 'audio', observer });

    const router = transportsFactory(deps);
    // No participantId in the body — the only source is the transport.
    const req = authedReq({ kind: 'audio', rtpParameters: {} });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());

    assert.equal(roomCalls.length, 1, 'producer must be attached to the transport participant');
    assert.equal(roomCalls[0].pid, 'anon-1757000000000-42');
    assert.equal(events[0].name, 'producer.added');
    assert.equal(events[0].payload.participantId, 'anon-1757000000000-42');
    assert.equal(webhookEvents[0].name, 'stream.started');
    assert.equal(webhookEvents[0].payload.participantId, 'anon-1757000000000-42');

    observer.emit('close');
    assert.equal(events[1].name, 'producer.removed');
    assert.equal(events[1].payload.participantId, 'anon-1757000000000-42');
    assert.equal(webhookEvents[1].name, 'stream.ended');
    assert.equal(webhookEvents[1].payload.participantId, 'anon-1757000000000-42');
  });

  it('an explicit body participantId still wins over the transport', async () => {
    const deps = authedDeps();
    const roomCalls = [];
    deps.roomManager.addProducerToParticipant = async (arn, pid) => { roomCalls.push(pid); };
    deps.transportManager.getTransport = () => ({ participantId: 'anon-fallback', roomId: 'arn:x' });
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer: new EventEmitter() });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {}, participantId: 'member-1' });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());
    assert.deepEqual(roomCalls, ['member-1']);
  });

  it('a transport with no participantId leaves the events unattributed rather than inventing one', async () => {
    const deps = authedDeps();
    const events = [];
    deps.streamEventsHub = { emit(arn, name, payload) { events.push({ name, payload }); } };
    deps.transportManager.getTransport = () => ({ roomId: 'arn:x' });
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer: new EventEmitter() });
    const router = transportsFactory(deps);
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/produce',
      authedReq({ kind: 'video', rtpParameters: {} }), res);
    assert.equal(res.body.id, 'prod-1', 'media must still be produced');
    assert.equal(events[0].payload.participantId, undefined,
      'no synthetic per-request id: a fresh one per produce call would split a peer across participants');
  });

  it('fires meshPipeManager.fanOutProducer when configured (errors swallowed)', async () => {
    const fanCalls = [];
    const meshPipeManager = {
      fanOutProducer(args) {
        fanCalls.push(args);
        return Promise.reject(new Error('fan-fail'));
      },
    };
    const deps = authedDeps({ meshPipeManager });
    const observer = new EventEmitter();
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer });
    deps.transportManager.getProducer = (id) => ({ id, kind: 'video', observer });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {}, participantId: 'p1' });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/produce', req, res);
    assert.equal(fanCalls.length, 1);
    assert.equal(fanCalls[0].roomId, 'arn:x');
    assert.equal(fanCalls[0].participantId, 'p1');
    // Despite the fan-out reject, response still 200.
    assert.equal(res.body.id, 'prod-1');
  });

  it('streamEventsHub emits producer.added immediately + producer.removed on observer close', async () => {
    const events = [];
    const streamEventsHub = {
      emit(arn, name, payload) { events.push({ arn, name, payload }); },
    };
    const deps = authedDeps({ streamEventsHub });
    const observer = new EventEmitter();
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer });
    deps.transportManager.getProducer = (id) => ({ id, kind: 'video', observer });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {}, participantId: 'p1' });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());
    assert.equal(events.length, 1);
    assert.equal(events[0].name, 'producer.added');
    assert.equal(events[0].payload.producerId, 'prod-1');
    assert.equal(events[0].payload.participantId, 'p1');
    assert.equal(events[0].payload.isPiped, false);

    // Trigger the observer close → producer.removed should fire.
    observer.emit('close');
    assert.equal(events.length, 2);
    assert.equal(events[1].name, 'producer.removed');
    assert.equal(events[1].payload.producerId, 'prod-1');
  });

  it('webhookDispatcher emits stream.started immediately + stream.ended on observer close', async () => {
    const webhookEvents = [];
    const webhookDispatcher = {
      emit(arn, name, payload) {
        webhookEvents.push({ arn, name, payload });
        return Promise.resolve();
      },
    };
    const deps = authedDeps({ webhookDispatcher });
    const observer = new EventEmitter();
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'audio', observer });
    deps.transportManager.getProducer = (id) => ({ id, kind: 'audio', observer });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'audio', rtpParameters: {}, participantId: 'p1' });
    await runRoute(router, 'POST', '/transports/:tid/produce', req, makeRes());
    assert.equal(webhookEvents.length, 1);
    assert.equal(webhookEvents[0].name, 'stream.started');
    assert.equal(webhookEvents[0].payload.kind, 'audio');

    observer.emit('close');
    assert.equal(webhookEvents.length, 2);
    assert.equal(webhookEvents[1].name, 'stream.ended');
    assert.equal(webhookEvents[1].payload.producerId, 'prod-1');
  });

  it('recordingManager.startRecording NO_PRODUCERS rejection is swallowed', async () => {
    const recordingCalls = [];
    const recordingManager = {
      startRecording(arn) {
        recordingCalls.push(arn);
        const err = new Error('no producers yet');
        err.code = 'NO_PRODUCERS';
        return Promise.reject(err);
      },
    };
    const deps = authedDeps({ recordingManager });
    deps.transportManager.createProducer = async () => ({ id: 'prod-1', kind: 'video', observer: new EventEmitter() });
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {}, participantId: 'p1' });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/produce', req, res);
    // Wait a microtask so the fire-and-forget catch runs without throwing.
    await new Promise(r => setImmediate(r));
    assert.deepEqual(recordingCalls, ['arn:x']);
    assert.equal(res.body.id, 'prod-1');
  });

  it('thumbnailManager.ensureChannel is called only for kind=video', async () => {
    const thumbCalls = [];
    const thumbnailManager = {
      ensureChannel(arn) { thumbCalls.push(arn); return Promise.resolve(); },
    };
    const deps = authedDeps({ thumbnailManager });
    deps.transportManager.createProducer = async (_tid, { kind }) => ({ id: 'prod-1', kind, observer: new EventEmitter() });

    // First call: audio → no thumbnail.
    const router = transportsFactory(deps);
    await runRoute(router, 'POST', '/transports/:tid/produce',
      authedReq({ kind: 'audio', rtpParameters: {}, participantId: 'p1' }), makeRes());
    assert.equal(thumbCalls.length, 0);

    // Second call: video → thumbnail fires.
    await runRoute(router, 'POST', '/transports/:tid/produce',
      authedReq({ kind: 'video', rtpParameters: {}, participantId: 'p1' }), makeRes());
    assert.deepEqual(thumbCalls, ['arn:x']);
  });

  it('createProducer throw → 500 with error message', async () => {
    const deps = authedDeps();
    deps.transportManager.createProducer = async () => { throw new Error('codec mismatch'); };
    const router = transportsFactory(deps);
    const req = authedReq({ kind: 'video', rtpParameters: {} });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/produce', req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'codec mismatch');
  });
});

// ── POST /transports/:tid/consume ─────────────────────────────────────────────

describe('POST /transports/:tid/consume', () => {
  it('returns 400 when transportManager.canConsume is false', async () => {
    const deps = makeDeps();
    withProducer(deps, 'arn:x', 'prod-1');
    deps.transportManager.canConsume = () => false;
    let createCalled = false;
    deps.transportManager.createConsumer = async () => { createCalled = true; };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: 'arn:x', tid: 't-1' },
      body: { producerId: 'prod-1', rtpCapabilities: {} },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/consume', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'cannot consume');
    assert.equal(createCalled, false);
  });

  it('creates consumer with paused:false and serializes the wire shape', async () => {
    const deps = makeDeps();
    withProducer(deps, 'arn:x', 'prod-1');
    let createArgs = null;
    deps.transportManager.canConsume = (tid, { producerId, rtpCapabilities }) => {
      assert.equal(tid, 't-1');
      assert.equal(producerId, 'prod-1');
      assert.deepEqual(rtpCapabilities, { codecs: [] });
      return true;
    };
    deps.transportManager.createConsumer = async (tid, args) => {
      createArgs = { tid, args };
      return {
        id: 'cons-9',
        kind: 'video',
        rtpParameters: { codecs: [{ mimeType: 'video/VP8' }] },
        type: 'simulcast',
      };
    };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: 'arn:x', tid: 't-1' },
      body: { producerId: 'prod-1', rtpCapabilities: { codecs: [] } },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/consume', req, res);
    assert.equal(createArgs.tid, 't-1');
    assert.equal(createArgs.args.paused, false);
    assert.deepEqual(res.body, {
      id: 'cons-9',
      producerId: 'prod-1',
      kind: 'video',
      rtpParameters: { codecs: [{ mimeType: 'video/VP8' }] },
      type: 'simulcast',
    });
  });

  it('createConsumer throw → 500 with error message', async () => {
    const deps = makeDeps();
    withProducer(deps, 'arn:x', 'prod-1');
    deps.transportManager.createConsumer = async () => { throw new Error('out of slots'); };
    const router = transportsFactory(deps);
    const req = makeReq({
      params: { arn: 'arn:x', tid: 't-1' },
      body: { producerId: 'prod-1', rtpCapabilities: {} },
    });
    const res = makeRes();
    await runRoute(router, 'POST', '/transports/:tid/consume', req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'out of slots');
  });
});
