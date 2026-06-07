/**
 * Unit tests for DELETE /:arn/participants/:participantId — explicit
 * participant reap fast-path used by platform-api when the FE clicks
 * "leave call".
 *
 * Validates:
 *   1. 401 when Authorization header is missing
 *   2. 403 when the bearer token is neither admin nor a valid streamKey
 *   3. 204 + leaveRoom() called with the participantId on success
 *   4. 204 when the room is unknown on this pod (idempotent, was 404)
 *   5. 204 when the participant is unknown in the room (idempotent, was 404)
 *   6. Second reap (idempotent) returns 204, NOT 500
 *   7. Screen-share sibling pid (`xxx:screen`) is also reaped when present
 *   8. metrics.observeParticipantReap is called with the right outcome
 *   9. Producers on the participant are proactively close()'d
 *
 * Mocks the bare minimum: channelStore (resolveByKey/get), roomManager
 * (getRoom/leaveRoom), transportManager.getProducer, and the metrics module
 * is observed via require-cache injection.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeReq({ params = {}, headers = {} } = {}) {
  return { params, headers, query: {}, path: '/', originalUrl: '/' };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    type() { return this; },
    send(b) { this.body = b; return this; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    end() { return this; },
  };
}

const ADMIN = 'admin-token-for-reap-tests';

function adminAuth() { return { authorization: `Bearer ${ADMIN}` }; }

// Build a fake room manager + room. Producers are tracked by close-count so
// the test can assert proactive close() was invoked.
function makeRoom(participants = {}) {
  const room = { participants: new Map() };
  for (const [pid, producers] of Object.entries(participants)) {
    const prodMap = new Map();
    for (const prodId of producers) prodMap.set(prodId, { id: prodId });
    room.participants.set(pid, { id: pid, producers: prodMap });
  }
  return room;
}

function makeDeps({ room, producers = {}, channel = { arn: 'arn:test' } } = {}) {
  const closed = [];
  const left = [];
  const channelStore = {
    async get(arn) { return channel && channel.arn === arn ? channel : null; },
    async resolveByKey(_tok) { return null; }, // admin path only in these tests
  };
  const roomManager = {
    getRoom(_arn) { return room; },
    async leaveRoom(pid) {
      left.push(pid);
      if (!room) return null;
      const part = room.participants.get(pid);
      if (!part) return null;
      room.participants.delete(pid);
      return part;
    },
  };
  const transportManager = {
    getProducer(id) {
      if (!producers[id]) return null;
      return { id, close() { closed.push(id); } };
    },
  };
  return { deps: { channelStore, roomManager, transportManager }, closed, left };
}

// Build the router and isolate the metrics module so each test gets a clean
// counter. We patch the metrics module's `observeParticipantReap` via the
// require-cache after require(). The router import pulls in lots of
// dependencies; isolate the cache so config side-effects don't leak.
function loadRouterWithMetricsHook(observeFn) {
  // Clear and re-load index.js + its observability/metrics dep so we can
  // monkey-patch the helper before the router calls into it.
  const srcRoot = path.join(__dirname, '..', '..', '..', 'src');
  const idxPath = path.join(srcRoot, 'api', 'channels', 'index.js');
  const metricsPath = path.join(srcRoot, 'observability', 'metrics.js');
  delete require.cache[idxPath];
  // metrics is a singleton; don't reload, just patch.
  const metrics = require(metricsPath);
  const original = metrics.observeParticipantReap;
  metrics.observeParticipantReap = observeFn;
  const factory = require(idxPath);
  return { factory, restore: () => { metrics.observeParticipantReap = original; } };
}

// Pull the participant-reap handler out of the express router. We don't want
// to mount express + the full middleware chain in a unit test; instead we
// pluck the handler function off the router's stack by route signature.
function getReapHandler(router) {
  for (const layer of router.stack) {
    if (!layer.route) continue;
    if (layer.route.path !== '/:arn/participants/:participantId') continue;
    if (!layer.route.methods.delete) continue;
    // Last handler in the stack is the actual reap handler.
    const handlers = layer.route.stack;
    return handlers[handlers.length - 1].handle;
  }
  throw new Error('participant-reap route not found on router');
}

async function runTest(name, fn) {
  try {
    process.env.ADMIN_TOKEN = ADMIN;
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ── Cases ────────────────────────────────────────────────────────────────────

async function testMissingAuthIs401() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const { deps } = makeDeps({ room: makeRoom({ alice: ['p-1'] }) });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:test', participantId: 'alice' }, headers: {} }), res);
    assert.strictEqual(res.statusCode, 401);
  } finally { restore(); }
}

async function testInvalidTokenIs403() {
  const { factory, restore } = loadRouterWithMetricsHook(() => {});
  try {
    const { deps } = makeDeps({ room: makeRoom({ alice: ['p-1'] }) });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: { authorization: 'Bearer not-the-admin-token' },
    }), res);
    assert.strictEqual(res.statusCode, 403);
  } finally { restore(); }
}

async function testReapSuccess204() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const room = makeRoom({ alice: ['prod-1', 'prod-2'] });
    const { deps, closed, left } = makeDeps({ room, producers: { 'prod-1': true, 'prod-2': true } });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(left, ['alice']);
    assert.deepStrictEqual(closed.sort(), ['prod-1', 'prod-2']);
    assert.deepStrictEqual(observed, ['reaped']);
  } finally { restore(); }
}

async function testNoRoomIs204() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const { deps } = makeDeps({ room: null });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(observed, ['not_found']);
  } finally { restore(); }
}

async function testUnknownParticipantIs204() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const room = makeRoom({ someone: ['p-x'] });
    const { deps } = makeDeps({ room, producers: { 'p-x': true } });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'ghost' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(observed, ['not_found']);
  } finally { restore(); }
}

async function testSecondReapIsIdempotent204() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const room = makeRoom({ alice: ['p-1'] });
    const { deps } = makeDeps({ room, producers: { 'p-1': true } });
    const router = factory(deps);
    const handler = getReapHandler(router);
    // First call → 204
    let res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    // Second call → 204 (idempotent — NOT 500, NOT 404)
    res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(observed, ['reaped', 'not_found']);
  } finally { restore(); }
}

async function testScreenSharingSiblingAlsoReaped() {
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const room = makeRoom({
      alice: ['cam-1'],
      'alice:screen': ['scr-1'],
    });
    const { deps, closed, left } = makeDeps({
      room,
      producers: { 'cam-1': true, 'scr-1': true },
    });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(left.sort(), ['alice', 'alice:screen']);
    assert.deepStrictEqual(closed.sort(), ['cam-1', 'scr-1']);
    assert.deepStrictEqual(observed, ['reaped']);
  } finally { restore(); }
}

async function testScreenSharingSiblingAbsentIsBenign() {
  // alice exists but alice:screen does not — should still 204, only reap alice.
  const observed = [];
  const { factory, restore } = loadRouterWithMetricsHook((o) => observed.push(o));
  try {
    const room = makeRoom({ alice: ['cam-1'] });
    const { deps, left } = makeDeps({ room, producers: { 'cam-1': true } });
    const router = factory(deps);
    const handler = getReapHandler(router);
    const res = makeRes();
    await handler(makeReq({
      params: { arn: 'arn:test', participantId: 'alice' },
      headers: adminAuth(),
    }), res);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(left, ['alice']);
    assert.deepStrictEqual(observed, ['reaped']);
  } finally { restore(); }
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== DELETE /channels/:arn/participants/:pid (explicit reap) ===');
  const results = [];
  results.push(await runTest('401 when missing Authorization header', testMissingAuthIs401));
  results.push(await runTest('403 when token is neither admin nor streamKey', testInvalidTokenIs403));
  results.push(await runTest('204 on successful reap; producers closed; leaveRoom called', testReapSuccess204));
  results.push(await runTest('204 when room is unknown on this pod (idempotent)', testNoRoomIs204));
  results.push(await runTest('204 when participant is unknown in room (idempotent)', testUnknownParticipantIs204));
  results.push(await runTest('idempotent: second reap returns 204 (not 404, not 500)', testSecondReapIsIdempotent204));
  results.push(await runTest('screen-share sibling pid is also reaped when present', testScreenSharingSiblingAlsoReaped));
  results.push(await runTest('absent screen-share sibling does not affect primary reap', testScreenSharingSiblingAbsentIsBenign));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
