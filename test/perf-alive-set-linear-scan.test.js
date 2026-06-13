/**
 * Regression guard for AUDIT-PERFORMANCE-2026-06-13 win-2:
 * Remove alive-set O(N) linear scan in the WHIP/WHEP redirect middleware.
 *
 * The back-compat fallback path (when aliveIdSet() isn't wired) previously
 * called .map(n => n.id || n.nodeId).includes(owner.nodeId) — an O(N) alloc
 * + scan per request. The fix builds a Set and uses .has() instead.
 *
 * Tests:
 *   1. Source-text guard: no `.includes(owner.nodeId)` call after the
 *      `getAliveNodes()` call in the fallback branch.
 *   2. Behavioral: back-compat path falls through to next() when the owner
 *      is NOT in the alive set (dead-owner skip).
 *   3. Behavioral: back-compat path issues a 307 when the owner IS alive.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC_PATH = path.join(__dirname, '../src/api/channels/index.js');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ── Source-text guard ────────────────────────────────────────────────────────

async function testNoLinearScan() {
  const src = fs.readFileSync(SRC_PATH, 'utf8');

  // Extract just the fallback branch text (between getAliveNodes and the
  // closing brace of that else-if block) to avoid false-positives from other
  // lines.
  const fallbackMatch = src.match(
    /getAliveNodes\(\)[^}]*?aliveIdSet\.has\(owner\.nodeId\)/s
  );
  assert.ok(
    fallbackMatch,
    'fallback branch must use new Set(...).has(owner.nodeId), not .includes()'
  );

  // The old pattern .includes(owner.nodeId) must NOT appear after getAliveNodes.
  const afterGetAliveNodes = src.slice(src.indexOf('getAliveNodes()'));
  // Only look within the nearby block — the first 300 chars is the fallback branch.
  const nearbyBlock = afterGetAliveNodes.slice(0, 500);
  assert.ok(
    !nearbyBlock.includes('.includes(owner.nodeId)'),
    'alive-set fallback must not use O(N) .includes() linear scan'
  );
}

// ── Behavioral: redirect skipped when owner is NOT in alive set ──────────────

// Minimal stub of the channels router deps for the pre-WHIP redirect middleware.
// We exercise the middleware by driving it directly via a minimal express-like
// mock — no real mediasoup or Redis required.

function makeOwner(nodeId) {
  return { nodeId };
}

function makeReq(arnSegment) {
  return {
    path: `/${encodeURIComponent(arnSegment)}/whip`,
    originalUrl: `/api/channels/${encodeURIComponent(arnSegment)}/whip`,
    log: {
      info() {},
      warn() {},
      error() {},
      debug() {},
      child() { return this; },
    },
    headers: {},
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    _headers: {},
    _body: null,
    setHeader(k, v) { this._headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    type(t) { return this; },
    send(b) { this._body = b; return this; },
  };
  return res;
}

/**
 * Build a minimal deps bag that triggers the pre-WHIP redirect middleware and
 * routes through the getAliveNodes back-compat branch (no aliveIdSet).
 *
 * The channels router factory wires the middleware when _clusterAdapter is
 * present. We inject a coordination stub that returns the specified owner.
 *
 * Prerequisites the middleware checks before running:
 *  - channelOwnership must be non-null (destructured from deps at line 780)
 *  - deps.redisMesh.connected must be true (guards entry of the middleware)
 *  - req.path must match one of OWNED_PATTERNS (e.g. /encodedArn/whip)
 */
function makeDeps({ owner, aliveNodes, nodeId = 'self-node' }) {
  return {
    nodeId,
    // coordination.routeChannel() returns the owner for any ARN.
    coordination: {
      async routeChannel(_arn) { return owner; },
    },
    // Back-compat path: aliveIdSet not present, getAliveNodes present.
    _clusterAdapter: {
      getAliveNodes() { return aliveNodes; },
      // Deliberately omit aliveIdSet so the fallback branch is exercised.
    },
    // channelOwnership stub — must be non-null for the middleware guard at line 840.
    channelOwnership: {
      async resolve(_arn) { return owner; },
      async claim(_arn) {},
      async release(_arn) {},
    },
    // redisMesh.connected must be true for the middleware to run (line 840 guard).
    redisMesh: { connected: true },
    // Provide enough stubs for the router to initialise without crashing.
    channelStore: {
      async get() { return null; },
      async resolveByKey() { return null; },
    },
    roomManager: {
      getRoom() { return null; },
      async createRoom() { return null; },
    },
    workerPool: { getWorker() { return null; } },
    metrics: {},
  };
}

/**
 * Drive the pre-WHIP redirect middleware (the `use()` registered before the
 * WHIP route) by loading the channels index and firing a synthetic request
 * through the express router stack.
 *
 * Returns { nextCalled, res } so tests can assert whether it fell through or
 * sent a 307.
 *
 * The redirect middleware terminates either by calling next() or by calling
 * res.status(307)...send() without calling next(). We detect the 307 case
 * by awaiting the middleware's returned Promise (it's async) and then
 * checking res.statusCode.
 */
async function driveRedirectMiddleware(deps, req, res) {
  // Clear module cache so env-var / flag captures are fresh.
  delete require.cache[require.resolve('../src/api/channels/index')];
  const channelsIndex = require('../src/api/channels/index');
  const router = channelsIndex(deps);

  const stack = router.stack || [];
  const useLayers = stack.filter((l) => !l.route);

  let nextCalled = false;
  const next = () => { nextCalled = true; };

  // Run all non-route middleware layers in sequence. Each layer is async,
  // so we await the returned promise. The redirect middleware either calls
  // next() or returns after writing the 307 — both paths are awaited.
  for (const layer of useLayers) {
    if (res.statusCode === 307) break;
    try {
      const ret = layer.handle(req, res, next);
      if (ret && typeof ret.then === 'function') await ret;
    } catch (e) {
      throw e;
    }
    // If next() was called synchronously inside the layer, it continues.
    // If the layer sent a 307, the for-loop check above will catch it next iteration.
  }

  return { nextCalled, res };
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== perf win-2: alive-set back-compat branch uses Set.has (AUDIT-PERFORMANCE-2026-06-13) ===');
  let pass = 0, fail = 0;

  if (await runTest('source-text: no .includes(owner.nodeId) in alive-set fallback branch', testNoLinearScan)) pass++; else fail++;

  if (await runTest('behavioral: back-compat getAliveNodes — dead owner causes redirect-skip (next called)', async () => {
    const arn = 'arn:test:channel:dead-owner';
    // owner is node-DEAD which is NOT in aliveNodes.
    const owner = makeOwner('node-DEAD');
    const aliveNodes = [
      { nodeId: 'node-A' },
      { id: 'node-B' }, // id variant
      { nodeId: 'node-C' },
    ];
    const deps = makeDeps({ owner, aliveNodes, nodeId: 'self-node' });
    const req = makeReq(arn);
    const res = makeRes();

    const { nextCalled } = await driveRedirectMiddleware(deps, req, res);

    assert.strictEqual(nextCalled, true,
      'dead owner not in alive-set must cause next() (redirect-skip)');
    assert.notStrictEqual(res.statusCode, 307,
      'dead owner must NOT result in a 307 redirect');
  })) pass++; else fail++;

  if (await runTest('behavioral: back-compat getAliveNodes — alive owner causes 307 redirect', async () => {
    const arn = 'arn:test:channel:alive-owner';
    const owner = makeOwner('node-ALIVE');
    // owner IS in aliveNodes.
    const aliveNodes = [
      { nodeId: 'node-A' },
      { nodeId: 'node-ALIVE' }, // present
      { nodeId: 'node-C' },
    ];
    const deps = makeDeps({ owner, aliveNodes, nodeId: 'self-node' });
    const req = makeReq(arn);
    const res = makeRes();

    const { nextCalled } = await driveRedirectMiddleware(deps, req, res);

    assert.strictEqual(res.statusCode, 307,
      'alive owner in alive-set must cause 307 redirect');
    assert.strictEqual(nextCalled, false,
      '307 redirect must NOT call next()');
    assert.ok(res._headers && res._headers.Location,
      '307 must include a Location header');
  })) pass++; else fail++;

  if (await runTest('behavioral: back-compat getAliveNodes — id variant matches (n.id fallback)', async () => {
    const arn = 'arn:test:channel:id-variant';
    // owner uses nodeId but alive list uses .id (the n.id || n.nodeId shape).
    const owner = makeOwner('node-ID-VARIANT');
    const aliveNodes = [
      { id: 'node-ID-VARIANT' }, // id-variant member
    ];
    const deps = makeDeps({ owner, aliveNodes, nodeId: 'self-node' });
    const req = makeReq(arn);
    const res = makeRes();

    const { nextCalled } = await driveRedirectMiddleware(deps, req, res);

    assert.strictEqual(res.statusCode, 307,
      'alive owner matched via .id fallback must cause 307');
    assert.strictEqual(nextCalled, false);
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
