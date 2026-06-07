/**
 * Unit-level tests for src/api/channels/pickoff.js (D2 v1, hub#1366).
 *
 * Sibling to the integration suite (admission-gate-307.test.js): drives
 * the four pure helpers + the admission-gate-aware prefilter at the
 * helper boundary, without Express or chaos mocks. Faster failure
 * isolation when the integration suite breaks.
 *
 * Run: node --test test/api/pickoff-unit.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const CONSTANTS_PATH = '../../src/utils/constants';
const PICKOFF_PATH = '../../src/api/channels/pickoff';
// NOTE: don't bust the require cache for cluster-metrics — its module
// body registers prom-client gauges against the global Registry as a
// side effect; re-requiring throws "metric already registered".

const FLAG_VARS = [
  'LVS_ADMISSION_PICKOFF_307',
  'LVS_ADMISSION_PICKOFF_WHIP',
  'LVS_ADMISSION_PICKOFF_WHEP',
  'LVS_PICKOFF_SECRET',
  'MAX_PICKOFF_HOPS',
  'PICKOFF_MIN_HEADROOM_PCT',
];

// Snapshot/restore env vars and force a fresh require of pickoff.js +
// constants.js so the env flips actually take effect.
function freshLoad({ enableFlag = false, secret = '', minHeadroomPct } = {}) {
  for (const v of FLAG_VARS) delete process.env[v];
  if (enableFlag) process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
  if (secret) process.env.LVS_PICKOFF_SECRET = secret;
  if (minHeadroomPct != null) process.env.PICKOFF_MIN_HEADROOM_PCT = String(minHeadroomPct);
  delete require.cache[require.resolve(CONSTANTS_PATH)];
  delete require.cache[require.resolve(PICKOFF_PATH)];
  return {
    constants: require(CONSTANTS_PATH),
    pickoff: require(PICKOFF_PATH),
  };
}

function makeReq(headers = {}, extras = {}) {
  return {
    headers,
    requestId: 'req-fixture',
    method: 'POST',
    log: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } },
    ...extras,
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    headersSent: false,
    setHeader(k, v) { this.headers[k] = v; return this; },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; this.headersSent = true; return this; },
  };
  return res;
}

function makePeerLoadGossip(peers) {
  return {
    async getPeerLoadMap() {
      const m = new Map();
      for (const p of peers) {
        m.set(p.nodeId, {
          nodeId: p.nodeId,
          admissionGateInflight: p.inflight,
          admissionGateCapacity: p.capacity,
          cpuPct: p.cpuPct ?? 0,
          egressBps: p.egressBps ?? 0,
        });
      }
      return m;
    },
  };
}

function makeRouter({ nodeId = 'self-node', peerAddrs = {} } = {}) {
  return {
    nodeId,
    getOwnerHttpAddress(t) {
      if (!t) return null;
      if (peerAddrs[t]) return peerAddrs[t];
      return { host: `${t}.cluster.local`, port: 39001 };
    },
  };
}

// ── computePickoffToken ─────────────────────────────────────────────────────

describe('computePickoffToken', () => {
  it('produces a 64-char hex HMAC for valid inputs', () => {
    const { pickoff } = freshLoad();
    const tok = pickoff.computePickoffToken('arn:a', 'req-1', 'shh');
    assert.equal(typeof tok, 'string');
    assert.equal(tok.length, 64);
    assert.match(tok, /^[0-9a-f]{64}$/);
  });

  it('returns "" when any required input is missing', () => {
    const { pickoff } = freshLoad();
    assert.equal(pickoff.computePickoffToken('', 'req-1', 'shh'), '');
    assert.equal(pickoff.computePickoffToken('arn:a', '', 'shh'), '');
    assert.equal(pickoff.computePickoffToken('arn:a', 'req-1', ''), '');
    assert.equal(pickoff.computePickoffToken(null, null, null), '');
  });

  it('is deterministic for the same triple', () => {
    const { pickoff } = freshLoad();
    const a = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    const b = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    assert.equal(a, b);
  });

  it('differs when arn / requestId / secret change', () => {
    const { pickoff } = freshLoad();
    const base = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    assert.notEqual(base, pickoff.computePickoffToken('arn:b', 'r-1', 'shh'));
    assert.notEqual(base, pickoff.computePickoffToken('arn:a', 'r-2', 'shh'));
    assert.notEqual(base, pickoff.computePickoffToken('arn:a', 'r-1', 'other'));
  });

  it('matches a hand-computed HMAC-SHA256(arn|requestId)', () => {
    const { pickoff } = freshLoad();
    const expected = crypto.createHmac('sha256', 'shh').update('arn:a|r-1').digest('hex');
    assert.equal(pickoff.computePickoffToken('arn:a', 'r-1', 'shh'), expected);
  });
});

// ── verifyPickoffToken ──────────────────────────────────────────────────────

describe('verifyPickoffToken', () => {
  it('returns true for a freshly minted token', () => {
    const { pickoff } = freshLoad();
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:a', 'r-1', 'shh'), true);
  });

  it('rejects non-string token without throwing', () => {
    const { pickoff } = freshLoad();
    assert.equal(pickoff.verifyPickoffToken(null, 'arn:a', 'r-1', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken(undefined, 'arn:a', 'r-1', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken(12345, 'arn:a', 'r-1', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken({}, 'arn:a', 'r-1', 'shh'), false);
  });

  it('rejects empty string', () => {
    const { pickoff } = freshLoad();
    assert.equal(pickoff.verifyPickoffToken('', 'arn:a', 'r-1', 'shh'), false);
  });

  it('rejects when the expected token cannot be minted', () => {
    const { pickoff } = freshLoad();
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    // Missing secret → expected = '' → mismatch.
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:a', 'r-1', ''), false);
    assert.equal(pickoff.verifyPickoffToken(tok, '', 'r-1', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:a', '', 'shh'), false);
  });

  it('rejects when token length differs from expected', () => {
    const { pickoff } = freshLoad();
    // Length-mismatch path returns false WITHOUT calling timingSafeEqual.
    assert.equal(pickoff.verifyPickoffToken('deadbeef', 'arn:a', 'r-1', 'shh'), false);
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    assert.equal(pickoff.verifyPickoffToken(tok + 'aa', 'arn:a', 'r-1', 'shh'), false);
  });

  it('rejects when token is malformed hex of the right length', () => {
    const { pickoff } = freshLoad();
    // 64 chars but with a non-hex 'z' — Buffer.from(.., 'hex') stops at
    // the first non-hex char, leaving a shorter buffer than expected.
    const malformed = 'z'.repeat(64);
    assert.equal(pickoff.verifyPickoffToken(malformed, 'arn:a', 'r-1', 'shh'), false);
  });

  it('rejects when arn / requestId / secret differ from minting', () => {
    const { pickoff } = freshLoad();
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:b', 'r-1', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:a', 'r-2', 'shh'), false);
    assert.equal(pickoff.verifyPickoffToken(tok, 'arn:a', 'r-1', 'wrong'), false);
  });
});

// ── parsePickoffHeaders ─────────────────────────────────────────────────────

describe('parsePickoffHeaders', () => {
  it('returns defaults {0,[],""} when headers are absent', () => {
    const { pickoff } = freshLoad();
    const parsed = pickoff.parsePickoffHeaders(makeReq({}));
    assert.deepEqual(parsed, { hops: 0, trail: [], token: '' });
  });

  it('returns defaults when req or req.headers is missing', () => {
    const { pickoff } = freshLoad();
    assert.deepEqual(pickoff.parsePickoffHeaders(undefined), { hops: 0, trail: [], token: '' });
    assert.deepEqual(pickoff.parsePickoffHeaders({}), { hops: 0, trail: [], token: '' });
  });

  it('parses a valid hops header as integer', () => {
    const { pickoff } = freshLoad();
    const parsed = pickoff.parsePickoffHeaders(makeReq({
      'x-sfu-pickoff-hops': '3',
    }));
    assert.equal(parsed.hops, 3);
  });

  it('clamps invalid hops to 0 (NaN, negative, alphabetic)', () => {
    const { pickoff } = freshLoad();
    assert.equal(pickoff.parsePickoffHeaders(makeReq({ 'x-sfu-pickoff-hops': '' })).hops, 0);
    assert.equal(pickoff.parsePickoffHeaders(makeReq({ 'x-sfu-pickoff-hops': 'abc' })).hops, 0);
    assert.equal(pickoff.parsePickoffHeaders(makeReq({ 'x-sfu-pickoff-hops': '-1' })).hops, 0);
  });

  it('splits trail on commas, trims, and drops empties', () => {
    const { pickoff } = freshLoad();
    const parsed = pickoff.parsePickoffHeaders(makeReq({
      'x-sfu-pickoff-trail': ' node-1 , node-2 ,  , node-3',
    }));
    assert.deepEqual(parsed.trail, ['node-1', 'node-2', 'node-3']);
  });

  it('returns empty trail for empty / non-string trail header', () => {
    const { pickoff } = freshLoad();
    assert.deepEqual(pickoff.parsePickoffHeaders(makeReq({ 'x-sfu-pickoff-trail': '' })).trail, []);
    assert.deepEqual(pickoff.parsePickoffHeaders(makeReq({})).trail, []);
  });

  it('returns token only when string; non-string falls back to ""', () => {
    const { pickoff } = freshLoad();
    assert.equal(pickoff.parsePickoffHeaders(makeReq({ 'x-sfu-pickoff-token': 'abc' })).token, 'abc');
    // Node normalizes header keys to lowercase before this function sees them, so
    // a non-string value (numeric, undefined) defaults to ''.
    assert.equal(pickoff.parsePickoffHeaders(makeReq({})).token, '');
  });
});

// ── hasValidPickoffBypass ───────────────────────────────────────────────────

describe('hasValidPickoffBypass', () => {
  it('returns false when LVS_ADMISSION_PICKOFF_307 is OFF, even with valid token', () => {
    const { pickoff } = freshLoad({ enableFlag: false, secret: 'shh' });
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    const req = makeReq({ 'x-sfu-pickoff-token': tok }, { requestId: 'r-1' });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), false);
  });

  it('returns false when secret is unset (flag on but no secret)', () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: '' });
    const req = makeReq({ 'x-sfu-pickoff-token': 'deadbeef' }, { requestId: 'r-1' });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), false);
  });

  it('returns false when token header is absent', () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const req = makeReq({}, { requestId: 'r-1' });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), false);
  });

  it('returns false when requestId is missing', () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    const req = makeReq({ 'x-sfu-pickoff-token': tok }, { requestId: null });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), false);
  });

  it('returns true for a valid token + matching requestId + flag on', () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const tok = pickoff.computePickoffToken('arn:a', 'r-1', 'shh');
    const req = makeReq({ 'x-sfu-pickoff-token': tok }, { requestId: 'r-1' });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), true);
  });

  it('returns false when token was minted for a different arn', () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const tok = pickoff.computePickoffToken('arn:b', 'r-1', 'shh');
    const req = makeReq({ 'x-sfu-pickoff-token': tok }, { requestId: 'r-1' });
    assert.equal(pickoff.hasValidPickoffBypass(req, 'arn:a'), false);
  });
});

// ── tryEmit307Pickoff pre-flight gates ──────────────────────────────────────

describe('tryEmit307Pickoff pre-flight', () => {
  it('returns false (no 307) when master flag is off', async () => {
    const { pickoff } = freshLoad({ enableFlag: false });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res, deps: {},
    });
    assert.equal(out, false);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, null);
  });

  it('returns false when secret is missing while flag is on', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: '' });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whep', arn: 'arn:a', req: makeReq(), res,
      deps: { channelRouter: makeRouter() },
    });
    assert.equal(out, false);
    assert.equal(res.statusCode, 200);
  });

  it('returns false when channelRouter is absent', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res, deps: {},
    });
    assert.equal(out, false);
  });

  it('returns false when channelRouter has no getOwnerHttpAddress', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res,
      deps: { channelRouter: { nodeId: 'n1' } },
    });
    assert.equal(out, false);
  });

  it('returns false when MAX_PICKOFF_HOPS is reached on the inbound request', async () => {
    process.env.MAX_PICKOFF_HOPS = '2';
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const res = makeRes();
    const req = makeReq({ 'x-sfu-pickoff-hops': '2' });
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req, res,
      deps: {
        channelRouter: makeRouter(),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-1', inflight: 0, capacity: 100 },
        ]),
      },
    });
    assert.equal(out, false);
    assert.equal(res.body, null);
  });

  it('returns false when peerLoadGossip is absent (degraded → 503 fallthrough)', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res,
      deps: { channelRouter: makeRouter() },
    });
    assert.equal(out, false);
  });

  it('returns false when peerLoadMap is empty', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh' });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res,
      deps: {
        channelRouter: makeRouter(),
        peerLoadGossip: makePeerLoadGossip([]),
      },
    });
    assert.equal(out, false);
  });
});

// ── admission-gate prefilter (PICKOFF_MIN_HEADROOM_PCT) ─────────────────────

describe('admission-gate prefilter (PICKOFF_MIN_HEADROOM_PCT)', () => {
  it('emits 307 when a peer has admission-gate headroom', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip',
      arn: 'arn:a',
      req: makeReq({}, { originalUrl: '/api/channels/arn%3Aa/whip' }),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-fresh', inflight: 10, capacity: 100 },
        ]),
      },
    });
    assert.equal(out, true);
    assert.equal(res.statusCode, 307);
    assert.match(res.headers['Location'], /peer-fresh\.cluster\.local:39001/);
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], '1');
    assert.equal(res.headers['X-SFU-Pickoff-From'], 'self');
  });

  it('drops peers at >= (100 - minHeadroomPct)% admission-gate utilization', async () => {
    // minHeadroomPct=25 → ceiling = 75%. peer-saturated at 76 inflight (>=75)
    // gets dropped; with no other candidates, 307 falls through.
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip',
      arn: 'arn:a',
      req: makeReq(),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-hot', inflight: 76, capacity: 100 },
        ]),
      },
    });
    assert.equal(out, false);
  });

  it('keeps peers with inflight just under the ceiling', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a',
      req: makeReq({}, { originalUrl: '/api/channels/arn%3Aa/whip' }),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-warm', inflight: 74, capacity: 100 },
        ]),
      },
    });
    assert.equal(out, true);
    assert.equal(res.statusCode, 307);
    assert.match(res.headers['Location'], /peer-warm/);
  });

  it('skips the gate filter when capacity is 0 / NaN (non-D2 callers)', async () => {
    // Without admission-gate metadata, the prefilter is a no-op and the
    // peer is forwarded to pickLeastLoadedPeer untouched.
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a',
      req: makeReq({}, { originalUrl: '/api/channels/arn%3Aa/whip' }),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-no-gate-data', inflight: 0, capacity: 0 },
        ]),
      },
    });
    assert.equal(out, true);
    assert.match(res.headers['Location'], /peer-no-gate-data/);
  });

  it('appends self to the outgoing trail (loop guard)', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a',
      req: makeReq({ 'x-sfu-pickoff-trail': 'prev-1' },
        { originalUrl: '/api/channels/arn%3Aa/whip' }),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-x', inflight: 10, capacity: 100 },
        ]),
      },
    });
    assert.equal(res.statusCode, 307);
    assert.equal(res.headers['X-SFU-Pickoff-Trail'], 'prev-1,self');
  });

  it('excludes peers already on the trail', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a',
      req: makeReq({ 'x-sfu-pickoff-trail': 'peer-x' },
        { originalUrl: '/api/channels/arn%3Aa/whip' }),
      res,
      deps: {
        channelRouter: makeRouter({ nodeId: 'self' }),
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-x', inflight: 10, capacity: 100 },
        ]),
      },
    });
    // Only candidate is on the trail → excluded → no eligible peer.
    assert.equal(out, false);
  });

  it('returns false when getOwnerHttpAddress yields no addr for the picked target', async () => {
    const { pickoff } = freshLoad({ enableFlag: true, secret: 'shh', minHeadroomPct: 25 });
    const res = makeRes();
    const router = makeRouter({ nodeId: 'self' });
    router.getOwnerHttpAddress = () => null; // never resolves
    const out = await pickoff.tryEmit307Pickoff({
      scope: 'whip', arn: 'arn:a', req: makeReq(), res,
      deps: {
        channelRouter: router,
        peerLoadGossip: makePeerLoadGossip([
          { nodeId: 'peer-no-addr', inflight: 0, capacity: 100 },
        ]),
      },
    });
    assert.equal(out, false);
  });
});

// ── env-var cleanup ─────────────────────────────────────────────────────────

afterEach(() => {
  for (const v of FLAG_VARS) delete process.env[v];
});
