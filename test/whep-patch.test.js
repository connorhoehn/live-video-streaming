/**
 * Unit tests for the WHEP PATCH handler at
 * src/api/channels/whep-patch.js (factory `(deps) => [authMiddleware, handler]`).
 *
 * Covers:
 *   1. Trickle (no If-Match) → 204
 *   2. Restart (If-Match: *) → 200 with fresh ICE creds + ETag header + entry.etag mutated
 *   3. Wrong Content-Type → 415 + Accept response header
 *   4. Unknown transport id → 404
 *   5. Transport entry exists but type !== 'consumer' → 404
 *   6. Malformed SDP fragment (no ufrag, no candidate) → 400
 *   7. Stale ETag on restart → 412
 *   8. Wildcard If-Match accepted regardless of stored etag → 200
 *   9. Restart with no ufrag/pwd in body → 400
 *
 * Style mirrors test/whep.test.js (plain node:assert + makeReq/makeRes stubs,
 * factory invoked directly with mocked deps — no supertest, no Jest).
 */

const assert = require('node:assert');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log('  ✓', name);
    passed++;
  } catch (e) {
    console.error('  ✗', name, '\n   ', e && e.stack ? e.stack : e);
    failed++;
  }
}

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq({ method = 'PATCH', headers = {}, body = '', params = {}, query = {} } = {}) {
  // Normalize header lookup to lower-case to match Express-ish behaviour;
  // we also support direct property access as the test/whep.test.js stub does.
  const lower = {};
  for (const k of Object.keys(headers)) lower[k.toLowerCase()] = headers[k];
  return {
    method,
    headers: { ...headers, ...lower },
    body,
    params,
    query,
    get(name) {
      if (!name) return undefined;
      return this.headers[name] !== undefined
        ? this.headers[name]
        : this.headers[name.toLowerCase()];
    },
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    set(k, v) { this.headers[k] = v; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(code) { this.statusCode = code; return this; },
    send(b) { this.body = b; return this; },
    json(obj) { this.body = obj; return this; },
    end(b) { if (b !== undefined) this.body = b; return this; },
    getHeader(k) { return this.headers[k]; },
  };
  return res;
}

function mockChannelStore({ channels = [] } = {}) {
  const map = new Map(channels.map((ch) => [ch.arn, ch]));
  return {
    async get(arn) { return map.get(arn) || null; },
    async resolveByKey(key) {
      for (const ch of map.values()) {
        if (ch.streamKey === key) return ch;
      }
      return null;
    },
  };
}

/**
 * Transport manager mock that supports the restartIce flow PATCH needs.
 * The handler reads:
 *   - transports.get(transportId) → { transport, type, etag, ... }
 *   - entry.transport.restartIce() → { usernameFragment, password }
 *   - entry.transport.iceParameters → { usernameFragment, ... }
 */
function mockTransportManagerWithRestart() {
  const transports = new Map();
  return {
    transports,
    // Convenience to seed an entry in tests.
    _seed(id, partial) {
      const entry = {
        transport: {
          id,
          iceParameters: { usernameFragment: 'orig-ufrag', password: 'orig-pwd' },
          async restartIce() {
            return { usernameFragment: 'new-ufrag-xyz', password: 'new-pwd-1234567890abcdef' };
          },
        },
        type: 'consumer',
        roomId: 'arn:test',
        participantId: 'v',
        createdAt: new Date(),
        etag: '"seed-etag"',
        ...partial,
      };
      transports.set(id, entry);
      return entry;
    },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const TRICKLE_CT = 'application/trickle-ice-sdpfrag';

// A trickle-ICE fragment with only candidates (no new ufrag/pwd) — valid trickle.
const TRICKLE_FRAG = [
  'a=ice-options:trickle',
  'a=candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
  'a=candidate:2 1 UDP 2122252542 192.0.2.2 50001 typ host',
  '',
].join('\r\n');

// A full restart fragment that includes a new ufrag/pwd pair.
const RESTART_FRAG = [
  'a=ice-options:trickle',
  'a=ice-ufrag:new-ufrag-xyz',
  'a=ice-pwd:new-pwd-1234567890abcdef',
  'a=candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
  '',
].join('\r\n');

function loadHandler(deps) {
  return require('../src/api/channels/whep-patch')(deps);
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testPatchTrickleReturns204() {
  const arn = 'arn:test/trickle';
  const tid = 'transport-trickle-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 204, 'trickle (no If-Match) returns 204');
  // 204 must have no body and no ETag (spec).
  assert.ok(res.body == null || res.body === '' || res.body === undefined,
    'trickle 204 must have no body');
  assert.ok(!res.headers.ETag, 'trickle 204 must not set ETag');
}

async function testPatchRestartReturns200WithNewIce() {
  const arn = 'arn:test/restart';
  const tid = 'transport-restart-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  const entry = transportManager._seed(tid, { roomId: arn, etag: '"abc"' });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200, 'restart returns 200');
  assert.strictEqual(
    res.headers['Content-Type'],
    TRICKLE_CT,
    'restart response Content-Type is application/trickle-ice-sdpfrag',
  );
  assert.ok(typeof res.body === 'string', 'restart body is a string SDP fragment');
  assert.ok(res.body.includes('a=ice-ufrag:new-ufrag-xyz'),
    'restart body contains new ufrag from restartIce()');
  assert.ok(res.body.includes('a=ice-pwd:new-pwd-1234567890abcdef'),
    'restart body contains new pwd from restartIce()');
  assert.ok(res.headers.ETag, 'restart response sets a fresh ETag header');
  assert.notStrictEqual(res.headers.ETag, '"abc"',
    'restart ETag is rotated (not the seed)');
  assert.strictEqual(entry.etag, res.headers.ETag,
    'entry.etag is updated to the new ETag value');
}

async function testPatchWrongContentTypeReturns415() {
  const arn = 'arn:test/ct';
  const tid = 'transport-ct-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': 'application/sdp' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 415, 'wrong Content-Type returns 415');
  assert.ok(res.headers.Accept || res.headers.accept,
    'Accept response header must be set on 415');
  const acceptVal = res.headers.Accept || res.headers.accept;
  assert.ok(
    acceptVal && acceptVal.includes('trickle-ice-sdpfrag'),
    'Accept header advertises trickle-ice-sdpfrag',
  );
}

async function testPatchUnknownTransportReturns404() {
  const arn = 'arn:test/missing';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  // Intentionally do NOT seed.

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT },
    params: { arn: encodeURIComponent(arn), transportId: 'does-not-exist' },
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 404, 'unknown transport returns 404');
}

async function testPatchWhipTransportReturns404() {
  // Entry exists but is a producer (WHIP) transport. PATCH on the WHEP
  // endpoint must refuse to touch it — same 404 surface as "unknown".
  const arn = 'arn:test/wrong-type';
  const tid = 'transport-prod-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn, type: 'producer' });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 404,
    'producer-type transport must 404 on WHEP PATCH (no cross-direction mutation)');
}

async function testPatchMalformedFragmentReturns400() {
  const arn = 'arn:test/bad-frag';
  const tid = 'transport-bad-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: 'not sdp at all',
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 400, 'malformed fragment returns 400');
}

async function testPatchRestartStaleEtagReturns412() {
  const arn = 'arn:test/stale';
  const tid = 'transport-stale-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn, etag: '"abc"' });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '"xyz"' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 412,
    'If-Match mismatch on restart returns 412 Precondition Failed');
}

async function testPatchRestartWildcardIfMatchAccepted() {
  // Same as the happy-restart but with an arbitrary stored etag — `*`
  // must always match.
  const arn = 'arn:test/wildcard';
  const tid = 'transport-wild-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn, etag: '"completely-different"' });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    body: RESTART_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200,
    'If-Match: * is accepted regardless of stored etag');
  assert.ok(res.body && res.body.includes('a=ice-ufrag:new-ufrag-xyz'),
    'wildcard restart still returns new ICE creds');
}

async function testPatchRestartMissingCredsReturns400() {
  // If-Match present (signaling restart intent) but the fragment has no
  // new ufrag/pwd. Per the contract this is a 400.
  const arn = 'arn:test/no-creds';
  const tid = 'transport-nocreds-1';
  const channelStore = mockChannelStore({ channels: [{ arn, streamKey: 'k' }] });
  const transportManager = mockTransportManagerWithRestart();
  transportManager._seed(tid, { roomId: arn, etag: '"seed"' });

  const [authMw, handler] = loadHandler({ channelStore, transportManager });

  const req = makeReq({
    headers: { 'Content-Type': TRICKLE_CT, 'If-Match': '*' },
    params: { arn: encodeURIComponent(arn), transportId: tid },
    // Fragment only carries a candidate; no new ufrag/pwd → cannot restart.
    body: TRICKLE_FRAG,
  });
  const res = makeRes();
  await authMw(req, res, () => {});
  await handler(req, res);

  assert.strictEqual(res.statusCode, 400,
    'restart intent without new ufrag/pwd is a 400');
}

// ── Entrypoint ───────────────────────────────────────────────────────────────

async function main() {
  console.log('WHEP PATCH tests');

  // Force-disable auth so the middleware just calls next().
  const flags = require('../src/config/flags');
  const origRequireAuth = flags.WHEP_REQUIRE_AUTH;
  flags.WHEP_REQUIRE_AUTH = false;

  try {
    await runTest('trickle (no If-Match) returns 204', testPatchTrickleReturns204);
    await runTest('restart (If-Match: *) returns 200 with new ICE creds + fresh ETag', testPatchRestartReturns200WithNewIce);
    await runTest('wrong Content-Type returns 415 with Accept header', testPatchWrongContentTypeReturns415);
    await runTest('unknown transport id returns 404', testPatchUnknownTransportReturns404);
    await runTest('producer-type transport returns 404 on WHEP PATCH', testPatchWhipTransportReturns404);
    await runTest('malformed SDP fragment returns 400', testPatchMalformedFragmentReturns400);
    await runTest('restart with stale If-Match returns 412', testPatchRestartStaleEtagReturns412);
    await runTest('restart with wildcard If-Match is accepted', testPatchRestartWildcardIfMatchAccepted);
    await runTest('restart without new ufrag/pwd returns 400', testPatchRestartMissingCredsReturns400);
  } finally {
    flags.WHEP_REQUIRE_AUTH = origRequireAuth;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('test harness crashed:', e);
  process.exit(1);
});
