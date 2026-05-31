/**
 * Test: trace-context middleware (hub#1233)
 *
 * Verifies W3C traceparent ingest/synthesize + per-request child logger
 * binding. The middleware is the foundation for cross-service join
 * correlation — every WHIP/WHEP/Chat/Stage-WS log row must carry the
 * same `traceparent` for the runbook's `jq` filter to work.
 *
 * Run with: node test/middleware/traceContext.test.js
 */

'use strict';

const assert = require('assert');
const traceContextFactory = require('../../src/middleware/traceContext');
const {
  parseTraceparent,
  generateTraceparent,
  traceContextFromHeader,
} = traceContextFactory;

const VALID_TP = '00-0123456789abcdef0123456789abcdef-0011223344556677-01';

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

function mockReq(headers) {
  return { headers: headers || {} };
}

function mockRes() {
  const res = { headersSent: false, headers: {} };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  return res;
}

// ---------------------------------------------------------------------
// parseTraceparent
// ---------------------------------------------------------------------

function testParseAcceptsCanonical() {
  const ctx = parseTraceparent(VALID_TP);
  assert.strictEqual(ctx.version, '00');
  assert.strictEqual(ctx.traceId, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(ctx.parentId, '0011223344556677');
  assert.strictEqual(ctx.flags, '01');
  assert.strictEqual(ctx.full, VALID_TP);
}

function testParseRejectsMalformed() {
  assert.strictEqual(parseTraceparent('not a traceparent'), null);
  assert.strictEqual(parseTraceparent(''), null);
  assert.strictEqual(parseTraceparent(undefined), null);
  assert.strictEqual(parseTraceparent(null), null);
  assert.strictEqual(parseTraceparent(42), null);
}

function testParseRejectsInvalidHex() {
  // 31-hex trace-id, not 32
  assert.strictEqual(parseTraceparent('00-0123456789abcdef0123456789abcde-0011223344556677-01'), null);
  // uppercase rejected (spec mandates lowercase)
  assert.strictEqual(parseTraceparent(VALID_TP.toUpperCase()), null);
}

function testParseRejectsAllZeroTraceId() {
  const tp = '00-00000000000000000000000000000000-0011223344556677-01';
  assert.strictEqual(parseTraceparent(tp), null);
}

function testParseRejectsAllZeroParentId() {
  const tp = '00-0123456789abcdef0123456789abcdef-0000000000000000-01';
  assert.strictEqual(parseTraceparent(tp), null);
}

// ---------------------------------------------------------------------
// generateTraceparent
// ---------------------------------------------------------------------

function testGenerateValidSampled() {
  const ctx = generateTraceparent();
  assert.strictEqual(ctx.version, '00');
  assert.strictEqual(ctx.flags, '01');
  assert.match(ctx.full, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  // Generated value must round-trip through the parser.
  assert.deepStrictEqual(parseTraceparent(ctx.full), ctx);
}

function testGenerateFreshOnEachCall() {
  const a = generateTraceparent();
  const b = generateTraceparent();
  assert.notStrictEqual(a.traceId, b.traceId);
  assert.notStrictEqual(a.parentId, b.parentId);
}

// ---------------------------------------------------------------------
// Express middleware
// ---------------------------------------------------------------------

function testMiddlewareHonoursIncoming() {
  const mw = traceContextFactory();
  const req = mockReq({ traceparent: VALID_TP });
  const res = mockRes();
  let called = false;
  mw(req, res, () => { called = true; });
  assert.strictEqual(called, true, 'next() must be invoked');
  assert.strictEqual(req.traceparent, VALID_TP);
  assert.strictEqual(req.requestId, '0011223344556677');
  assert.strictEqual(res.headers.traceparent, VALID_TP);
  assert.ok(req.log, 'req.log must be bound');
  assert.strictEqual(typeof req.log.info, 'function');
}

function testMiddlewareSynthesizesWhenAbsent() {
  const mw = traceContextFactory();
  const req = mockReq({});
  const res = mockRes();
  mw(req, res, () => {});
  assert.match(req.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.strictEqual(req.traceparent.split('-')[2], req.requestId);
  assert.strictEqual(res.headers.traceparent, req.traceparent);
}

function testMiddlewareSynthesizesOnMalformed() {
  const mw = traceContextFactory();
  const req = mockReq({ traceparent: 'garbage' });
  const res = mockRes();
  mw(req, res, () => {});
  assert.match(req.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.notStrictEqual(req.traceparent, 'garbage');
}

function testMiddlewareToleratesHeadersAlreadySent() {
  const mw = traceContextFactory();
  const req = mockReq({});
  const res = {
    setHeader() { throw new Error('headers already sent'); },
  };
  // Must NOT throw — header-echo is best-effort.
  mw(req, res, () => {});
  assert.ok(req.traceparent);
  assert.ok(req.log);
}

function testMiddlewareIndependentRequests() {
  const mw = traceContextFactory();
  const r1 = mockReq({}); const s1 = mockRes();
  const r2 = mockReq({}); const s2 = mockRes();
  mw(r1, s1, () => {}); mw(r2, s2, () => {});
  assert.notStrictEqual(r1.traceparent, r2.traceparent);
  assert.notStrictEqual(r1.requestId, r2.requestId);
}

// ---------------------------------------------------------------------
// traceContextFromHeader (WS upgrade helper)
// ---------------------------------------------------------------------

function testHelperHonoursIncoming() {
  const ctx = traceContextFromHeader(VALID_TP, { fields: { arn: 'arn:x' } });
  assert.strictEqual(ctx.traceparent, VALID_TP);
  assert.strictEqual(ctx.requestId, '0011223344556677');
  assert.strictEqual(typeof ctx.log.info, 'function');
}

function testHelperSynthesizesOnUndefined() {
  const ctx = traceContextFromHeader(undefined);
  assert.match(ctx.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
}

function testHelperAcceptsCustomBaseLog() {
  const calls = [];
  const makeFake = (boundFields) => ({
    info(obj, msg) { calls.push({ type: 'info', boundFields, obj, msg }); },
    warn() {},
    error() {},
    debug() {},
    child(extra) { return makeFake({ ...boundFields, ...extra }); },
  });
  const fakeBase = {
    child(fields) { calls.push({ type: 'child', fields }); return makeFake(fields); },
  };
  const ctx = traceContextFromHeader(VALID_TP, {
    baseLog: fakeBase,
    fields: { arn: 'arn:x' },
  });
  // First child() call should fold traceparent + requestId + arn.
  const bound = calls[0];
  assert.strictEqual(bound.type, 'child');
  assert.strictEqual(bound.fields.traceparent, VALID_TP);
  assert.strictEqual(bound.fields.requestId, '0011223344556677');
  assert.strictEqual(bound.fields.arn, 'arn:x');
  assert.ok(ctx.log);
}

// ---------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------

async function main() {
  const results = [];
  results.push(await runTest('parseTraceparent accepts canonical v00', testParseAcceptsCanonical));
  results.push(await runTest('parseTraceparent rejects malformed', testParseRejectsMalformed));
  results.push(await runTest('parseTraceparent rejects invalid hex (W3C §3.2)', testParseRejectsInvalidHex));
  results.push(await runTest('parseTraceparent rejects all-zero trace-id', testParseRejectsAllZeroTraceId));
  results.push(await runTest('parseTraceparent rejects all-zero parent-id', testParseRejectsAllZeroParentId));
  results.push(await runTest('generateTraceparent produces valid sampled v00', testGenerateValidSampled));
  results.push(await runTest('generateTraceparent produces fresh ids each call', testGenerateFreshOnEachCall));
  results.push(await runTest('middleware honours an incoming traceparent', testMiddlewareHonoursIncoming));
  results.push(await runTest('middleware synthesizes when header is absent', testMiddlewareSynthesizesWhenAbsent));
  results.push(await runTest('middleware synthesizes when header is malformed', testMiddlewareSynthesizesOnMalformed));
  results.push(await runTest('middleware tolerates a response with headers already sent', testMiddlewareToleratesHeadersAlreadySent));
  results.push(await runTest('middleware gives two requests independent traceparents', testMiddlewareIndependentRequests));
  results.push(await runTest('traceContextFromHeader honours an incoming header', testHelperHonoursIncoming));
  results.push(await runTest('traceContextFromHeader synthesizes when header is undefined', testHelperSynthesizesOnUndefined));
  results.push(await runTest('traceContextFromHeader accepts a custom baseLog', testHelperAcceptsCustomBaseLog));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed`);
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error('runner crashed:', err);
  process.exit(1);
});
