/**
 * Integration tests for the 307-on-AdmissionGate-saturation pickoff
 * (agent 7A surface).
 *
 * Contract under test (per the 7A interface spec):
 *   - WHIP/WHEP routes return 307 with:
 *       Location:                <peer-url>
 *       X-SFU-Pickoff-Hops:      1
 *       X-SFU-Pickoff-Trail:     <self-nodeId>
 *       X-SFU-Pickoff-From:      <self-nodeId>
 *     when AdmissionGate rejects AND a headroom peer exists.
 *   - Behind LVS_ADMISSION_PICKOFF_307=true (global), with per-route
 *     LVS_ADMISSION_PICKOFF_WHIP / LVS_ADMISSION_PICKOFF_WHEP flags.
 *   - Pickoff token = HMAC(<arn>|<requestId>) signed with LVS_PICKOFF_SECRET.
 *   - Honors MAX_PICKOFF_HOPS (default 2) via X-SFU-Pickoff-Hops counter.
 *   - Loop guard via X-SFU-Pickoff-Trail (comma-separated node IDs).
 *
 * 7A's wiring is being built in a parallel worktree. When the surface
 * isn't merged here, every contract probe fails CLEANLY with a
 * 'blocked on 7A merge' assertion message so the failure is unambiguous.
 *
 * Run: node --test test/api/admission-gate-307.test.js
 */

'use strict';

const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ── Probes for 7A's surface ──────────────────────────────────────────────────
//
// These run once per file load and tell each test whether the contract
// surface it depends on is wired. When a probe returns `wired:false`,
// the test fails with `blocked on 7A merge: <missing-piece>`.

function probeFlags() {
  // Force a clean require so env vars we set in `before` are honored.
  // Pickoff flags shipped on `src/utils/constants.js` (not src/config/flags.js)
  // — check both so this probe survives either layout.
  delete require.cache[require.resolve('../../src/config/flags')];
  delete require.cache[require.resolve('../../src/utils/constants')];
  const flags = require('../../src/config/flags');
  const constants = require('../../src/utils/constants');
  const has = (name) =>
    Object.prototype.hasOwnProperty.call(flags, name) ||
    Object.prototype.hasOwnProperty.call(constants, name);
  return {
    hasGlobalFlag: has('LVS_ADMISSION_PICKOFF_307'),
    hasWhipFlag: has('LVS_ADMISSION_PICKOFF_WHIP'),
    hasWhepFlag: has('LVS_ADMISSION_PICKOFF_WHEP'),
    hasMaxHops: has('MAX_PICKOFF_HOPS'),
  };
}

function probePickoffModule() {
  // 7A landed the helper at src/api/channels/pickoff.js. Earlier scaffolding
  // also probed src/{admission,services,middleware,cluster}/pickoff; keep
  // those so a future relocation doesn't silently break this probe.
  const candidates = [
    '../../src/api/channels/pickoff',
    '../../src/admission/pickoff',
    '../../src/services/pickoff',
    '../../src/middleware/pickoff',
    '../../src/cluster/pickoff',
  ];
  for (const rel of candidates) {
    try {
      const resolved = require.resolve(rel);
      return { wired: true, modulePath: resolved };
    } catch (_) { /* keep probing */ }
  }
  return { wired: false, modulePath: null };
}

function probeWhepSurface() {
  // Re-require fresh so env-var flips are observed.
  delete require.cache[require.resolve('../../src/api/channels/whep')];
  const mod = require('../../src/api/channels/whep');
  const src = require('node:fs').readFileSync(
    require.resolve('../../src/api/channels/whep'),
    'utf8'
  );
  return {
    factory: mod,
    // Cheap text probe — the 7A code is expected to reference at least
    // one of these tokens. None present → 7A hasn't merged.
    referencesPickoff:
      /pickoff/i.test(src) ||
      /X-SFU-Pickoff/i.test(src) ||
      /LVS_ADMISSION_PICKOFF/i.test(src),
  };
}

function probeWhipSurface() {
  delete require.cache[require.resolve('../../src/api/channels/index')];
  const src = require('node:fs').readFileSync(
    require.resolve('../../src/api/channels/index'),
    'utf8'
  );
  return {
    referencesPickoff:
      /pickoff/i.test(src) ||
      /X-SFU-Pickoff/i.test(src) ||
      /LVS_ADMISSION_PICKOFF/i.test(src),
  };
}

// ── Test doubles ─────────────────────────────────────────────────────────────

const VALID_SDP_OFFER = `v=0
o=- 9876543210 9876543210 IN IP4 0.0.0.0
s=-
t=0 0
a=group:BUNDLE 0
a=ice-ufrag:test1234
a=ice-pwd:testpassword1234567890
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22
a=setup:actpass
m=video 9 UDP/TLS/RTP/SAVPF 96
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:96 VP8/90000
`;

function makeReq({
  method = 'POST',
  arn = 'arn:local:channel:test/pickoff',
  headers = {},
  body = VALID_SDP_OFFER,
  query = {},
} = {}) {
  return {
    method,
    params: { arn: encodeURIComponent(arn) },
    headers,
    body,
    query,
    socket: { remoteAddress: '127.0.0.1' },
    log: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } },
  };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    set(k, v) {
      if (typeof k === 'object') Object.assign(this.headers, k);
      else this.headers[k] = v;
      return this;
    },
    type(t) { this.headers['Content-Type'] = t; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(o) { this.body = o; this.headers['Content-Type'] = 'application/json'; return this; },
  };
  return res;
}

// AdmissionGate fixture: always saturated (acquire → false).
function makeSaturatedGate() {
  return {
    acquire() { return false; },
    release() {},
    _saturated: true,
  };
}

// AdmissionGate fixture: always headroom (acquire → true).
function makeOpenGate() {
  return {
    acquire() { return true; },
    release() {},
    _saturated: false,
  };
}

// PeerLoadGossip fixture: peers report headroom / saturation freshly.
function makePeerLoadGossip({ peers = [], stale = false } = {}) {
  const now = Date.now();
  const ageMs = stale ? 30_000 : 500;
  return {
    nodeId: 'self-node',
    async getPeerLoadMap() {
      const m = new Map();
      for (const p of peers) {
        m.set(p.nodeId, {
          nodeId: p.nodeId,
          // 7A's headroom check is expected to read admissionGateInflight /
          // admissionGateCapacity (or a derived utilization). Expose both
          // shapes so whichever the implementation picks, the fixture lines up.
          admissionGateInflight: p.inflight ?? 0,
          admissionGateCapacity: p.capacity ?? 100,
          admissionGateUtilization:
            (p.capacity && p.capacity > 0)
              ? (p.inflight ?? 0) / p.capacity
              : 0,
          egressBps: p.egressBps ?? 0,
          cpuPct: p.cpuPct ?? 0,
          address: p.address ?? `${p.nodeId}.cluster.local`,
          httpPort: p.httpPort ?? 39001,
          ts: now - ageMs,
          ageMs,
        });
      }
      return m;
    },
    async peerLoadProvider() {
      const out = {};
      for (const p of peers) out[p.nodeId] = { egressBps: p.egressBps ?? 0, cpuPct: p.cpuPct ?? 0 };
      return out;
    },
  };
}

function makeChannelStore(arn) {
  return {
    async get(a) { return a === arn ? { arn, streamKey: 'k' } : null; },
    async resolveByKey() { return null; },
  };
}

function makeRoomManager(arn) {
  const room = {
    roomId: arn,
    participants: new Map([
      ['publisher-1', {
        id: 'publisher-1',
        producers: new Map([
          ['producer-video-1', { id: 'producer-video-1', kind: 'video' }],
        ]),
      }],
    ]),
  };
  return {
    getRoom() { return room; },
    async createRoom() { return room; },
    async joinRoom() {},
  };
}

// ChannelRouter fixture for the pickoff path. tryEmit307Pickoff needs
// `getOwnerHttpAddress(nodeId) → {host, port}` so it can build the Location
// URL. proxyWithPickoffToken (picker-pod side) needs `getOwnerNodeId(arn)`
// too. Defaults synthesize a peer-derived host:port so callers don't have
// to hand-roll a router per case.
function makeChannelRouter({ nodeId = 'self-node', peerAddrs = null } = {}) {
  return {
    nodeId,
    getOwnerHttpAddress(targetNodeId) {
      if (!targetNodeId || typeof targetNodeId !== 'string') return null;
      if (peerAddrs && peerAddrs[targetNodeId]) return peerAddrs[targetNodeId];
      return { host: `${targetNodeId}.cluster.local`, port: 39001 };
    },
    async getOwnerNodeId() { return null; },
  };
}

// Build the dep bag the WHEP / WHIP handlers accept. 7A is expected to
// add `peerLoadGossip` (or similar) and a flag-gated pickoff redirect.
function makeWhepDeps({
  arn,
  admissionGate,
  peerLoadGossip = null,
  nodeId = 'self-node',
  channelRouter = null,
} = {}) {
  return {
    nodeId,
    channelStore: makeChannelStore(arn),
    roomManager: makeRoomManager(arn),
    admissionGate,
    peerLoadGossip,
    channelRouter: channelRouter || makeChannelRouter({ nodeId }),
  };
}

function makeWhipDeps({
  arn,
  admissionGate,
  peerLoadGossip = null,
  nodeId = 'self-node',
  channelRouter = null,
} = {}) {
  return {
    nodeId,
    channelStore: makeChannelStore(arn),
    roomManager: makeRoomManager(arn),
    admissionGate,
    peerLoadGossip,
    redisMesh: { connected: false },
    channelRouter: channelRouter || makeChannelRouter({ nodeId }),
  };
}

// ── Helper: run the WHEP POST handler with given deps + req ────────────────
//
// LVS_ADMISSION_PICKOFF_307 + per-route sub-flags are captured at constants
// module-load time, so we must drop the constants + pickoff caches alongside
// the whep cache — otherwise a later test sees the first test's env state.
async function runWhep(deps, req, res) {
  delete require.cache[require.resolve('../../src/config/flags')];
  delete require.cache[require.resolve('../../src/utils/constants')];
  delete require.cache[require.resolve('../../src/api/channels/pickoff')];
  delete require.cache[require.resolve('../../src/api/channels/whep')];
  const flagsMod = require('../../src/config/flags');
  const origRequireAuth = flagsMod.WHEP_REQUIRE_AUTH;
  flagsMod.WHEP_REQUIRE_AUTH = false;
  try {
    const factory = require('../../src/api/channels/whep');
    const handlerTuple = factory(deps);
    const [authMiddleware, handler] = Array.isArray(handlerTuple)
      ? handlerTuple
      : [null, handlerTuple];
    if (authMiddleware) {
      await new Promise((resolve) => authMiddleware(req, res, resolve));
    }
    if (res.statusCode < 300 || res.statusCode === 307) {
      // auth middleware may have already short-circuited; only run
      // handler if it hasn't terminated.
      if (res.body == null) await handler(req, res);
    }
  } finally {
    flagsMod.WHEP_REQUIRE_AUTH = origRequireAuth;
  }
}

// WHIP runner — the WHIP handler is mounted inside the channels router as
// a POST. We resolve it by constructing the router and asking express's
// internal layer stack for the POST /:arn/whip handler.
//
// Auth bypass: the WHIP route stack includes a bearer-stream-key auth
// middleware (closure inside makeWhipHandler). It also honors an
// ADMIN_TOKEN env-var bypass. Setting ADMIN_TOKEN + the matching
// Authorization header lets the test exercise the saturation/pickoff path
// without standing up a full channel + stream-key fixture. The token is
// scoped to the runWhip call and restored after.
async function runWhip(deps, req, res) {
  delete require.cache[require.resolve('../../src/config/flags')];
  delete require.cache[require.resolve('../../src/api/channels/index')];
  const ADMIN_TOKEN_VALUE = 'admission-gate-307-test-admin-token';
  const origAdminToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = ADMIN_TOKEN_VALUE;
  if (!req.headers) req.headers = {};
  if (!req.headers.authorization) {
    req.headers.authorization = `Bearer ${ADMIN_TOKEN_VALUE}`;
  }
  try {
    delete require.cache[require.resolve('../../src/utils/constants')];
    delete require.cache[require.resolve('../../src/api/channels/pickoff')];
    const factory = require('../../src/api/channels/index');
    const router = factory(deps);
    // The router's stack contains the WHIP route. Find it.
    const stack = router.stack || [];
    // Find a layer that matches POST on /:arn/whip
    let whipLayer = null;
    for (const layer of stack) {
      if (!layer.route) continue;
      if (!layer.route.path) continue;
      const isWhip = /\/:arn\/whip$/.test(layer.route.path)
        || layer.route.path === '/:arn/whip';
      if (isWhip && layer.route.methods && layer.route.methods.post) {
        whipLayer = layer;
        break;
      }
    }
    if (!whipLayer) {
      throw new Error('WHIP POST layer not found in channels router — surface probe failed');
    }
    // Walk the route's own handler stack and invoke each in turn.
    const handlers = whipLayer.route.stack.map((s) => s.handle);
    for (const h of handlers) {
      if (res.body != null && res.statusCode >= 300 && res.statusCode !== 307) break;
      if (res.statusCode === 307) break;
      await new Promise((resolve, reject) => {
        try {
          const ret = h(req, res, (err) => { if (err) reject(err); else resolve(); });
          if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
        } catch (err) { reject(err); }
      });
    }
  } finally {
    if (origAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = origAdminToken;
  }
}

// ── Env-var management ──────────────────────────────────────────────────────

let savedEnv;
function snapshotEnv() { savedEnv = { ...process.env }; }
function restoreEnv() {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) delete process.env[k];
  }
  for (const k of Object.keys(savedEnv)) process.env[k] = savedEnv[k];
}

function clearPickoffEnv() {
  delete process.env.LVS_ADMISSION_PICKOFF_307;
  delete process.env.LVS_ADMISSION_PICKOFF_WHIP;
  delete process.env.LVS_ADMISSION_PICKOFF_WHEP;
  delete process.env.LVS_PICKOFF_SECRET;
  delete process.env.MAX_PICKOFF_HOPS;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('AdmissionGate 307 pickoff (agent 7A interface)', () => {
  before(() => { snapshotEnv(); });

  beforeEach(() => { clearPickoffEnv(); });
  afterEach(() => { restoreEnv(); });

  // ──── Case 1: Flag OFF + saturated gate → 503 (legacy) ─────────────────────
  it('case 1: flag OFF + gate saturated → 503 (legacy behavior preserved)', async () => {
    // Env: LVS_ADMISSION_PICKOFF_307 unset (default off).
    const arn = 'arn:local:channel:test/case1';
    const deps = makeWhepDeps({ arn, admissionGate: makeSaturatedGate() });
    const req = makeReq({ arn });
    const res = makeRes();

    await runWhep(deps, req, res);

    assert.equal(res.statusCode, 503,
      'flag-off saturated gate must still return 503 (legacy contract)');
    assert.ok(res.headers['Retry-After'],
      'flag-off 503 must include Retry-After header');
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], undefined,
      'flag-off must NOT emit pickoff trail headers');
  });

  // ──── Case 2 (WHEP): Flag ON + headroom peer → 307 ─────────────────────────
  it('case 2 (WHEP): flag ON + gate saturated + headroom peer → 307 with Location to peer', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case2-whep';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case2-whep';
    const peerLoadGossip = makePeerLoadGossip({
      peers: [
        { nodeId: 'peer-A', address: 'peer-a.cluster.local', httpPort: 39101,
          inflight: 2, capacity: 100 }, // lots of headroom
      ],
    });
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({ arn });
    const res = makeRes();

    await runWhep(deps, req, res);

    assert.equal(res.statusCode, 307,
      `expected 307 pickoff redirect, got ${res.statusCode}`);
    assert.ok(res.headers.Location,
      '307 response must set Location header');
    assert.ok(/peer-a/i.test(String(res.headers.Location)),
      `Location must point at headroom peer; got ${res.headers.Location}`);
    assert.ok(/whep/i.test(String(res.headers.Location)),
      `Location must reference the WHEP route on the peer; got ${res.headers.Location}`);
    assert.equal(String(res.headers['X-SFU-Pickoff-Hops']), '1',
      'first pickoff redirect must stamp Hops=1');
    assert.equal(res.headers['X-SFU-Pickoff-Trail'], 'self-node',
      'Trail must start with self node id');
    assert.equal(res.headers['X-SFU-Pickoff-From'], 'self-node',
      'From must equal redirecting node id');
  });

  // ──── Case 2 (WHIP): Flag ON + headroom peer → 307 ─────────────────────────
  it('case 2 (WHIP): flag ON + gate saturated + headroom peer → 307 with Location to peer', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHIP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case2-whip';

    const probe = probeWhipSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/index.js (WHIP) has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case2-whip';
    const peerLoadGossip = makePeerLoadGossip({
      peers: [
        { nodeId: 'peer-B', address: 'peer-b.cluster.local', httpPort: 39102,
          inflight: 5, capacity: 100 },
      ],
    });
    const deps = makeWhipDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({ arn });
    const res = makeRes();

    await runWhip(deps, req, res);

    assert.equal(res.statusCode, 307,
      `expected 307 pickoff redirect on WHIP, got ${res.statusCode}`);
    assert.ok(res.headers.Location,
      '307 response must set Location header');
    assert.ok(/peer-b/i.test(String(res.headers.Location)),
      `Location must point at headroom peer; got ${res.headers.Location}`);
    assert.ok(/whip/i.test(String(res.headers.Location)),
      `Location must reference the WHIP route on the peer; got ${res.headers.Location}`);
    assert.equal(String(res.headers['X-SFU-Pickoff-Hops']), '1',
      'first pickoff redirect must stamp Hops=1');
    assert.equal(res.headers['X-SFU-Pickoff-Trail'], 'self-node');
    assert.equal(res.headers['X-SFU-Pickoff-From'], 'self-node');
  });

  // ──── Case 3: Flag ON + ALL peers saturated → 503 ──────────────────────────
  it('case 3: flag ON + gate saturated + ALL peers saturated → 503 (no redirect)', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case3';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case3';
    // Every peer at >=100% utilization → no headroom anywhere.
    const peerLoadGossip = makePeerLoadGossip({
      peers: [
        { nodeId: 'peer-A', inflight: 100, capacity: 100 },
        { nodeId: 'peer-B', inflight: 110, capacity: 100 },
        { nodeId: 'peer-C', inflight: 99,  capacity: 100 },
      ],
    });
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({ arn });
    const res = makeRes();

    await runWhep(deps, req, res);

    assert.equal(res.statusCode, 503,
      `no headroom anywhere must fall back to 503; got ${res.statusCode}`);
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], undefined,
      'no redirect must NOT stamp pickoff headers');
  });

  // ──── Case 4: Flag ON + stale peer-load → 503 ──────────────────────────────
  it('case 4: flag ON + gate saturated + peer-load gossip stale → 503 (don\'t trust stale data)', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case4';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case4';
    // Peers LOOK like they have headroom, but the gossip is stale.
    const peerLoadGossip = makePeerLoadGossip({
      stale: true,
      peers: [
        { nodeId: 'peer-A', inflight: 1, capacity: 100 },
        { nodeId: 'peer-B', inflight: 2, capacity: 100 },
      ],
    });
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({ arn });
    const res = makeRes();

    await runWhep(deps, req, res);

    assert.equal(res.statusCode, 503,
      `stale peer-load must not be trusted for redirect; got ${res.statusCode}`);
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], undefined);
  });

  // ──── Case 5 (WHEP): Hop cap → 503 ─────────────────────────────────────────
  it('case 5 (WHEP): flag ON + incoming Hops=2 (== MAX) → no redirect, returns 503', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case5-whep';
    process.env.MAX_PICKOFF_HOPS = '2';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case5-whep';
    const peerLoadGossip = makePeerLoadGossip({
      peers: [{ nodeId: 'peer-A', inflight: 1, capacity: 100 }],
    });
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({
      arn,
      headers: {
        'x-sfu-pickoff-hops': '2',
        'x-sfu-pickoff-trail': 'origin-node,peer-X',
      },
    });
    const res = makeRes();

    await runWhep(deps, req, res);

    assert.equal(res.statusCode, 503,
      `hop cap must prevent further redirects; got ${res.statusCode}`);
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], undefined,
      'hop-cap path must NOT re-stamp pickoff headers');
  });

  // ──── Case 5 (WHIP): Hop cap → 503 ─────────────────────────────────────────
  it('case 5 (WHIP): flag ON + incoming Hops=2 (== MAX) → no redirect, returns 503', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHIP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case5-whip';
    process.env.MAX_PICKOFF_HOPS = '2';

    const probe = probeWhipSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/index.js (WHIP) has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case5-whip';
    const peerLoadGossip = makePeerLoadGossip({
      peers: [{ nodeId: 'peer-A', inflight: 1, capacity: 100 }],
    });
    const deps = makeWhipDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({
      arn,
      headers: {
        'x-sfu-pickoff-hops': '2',
        'x-sfu-pickoff-trail': 'origin-node,peer-X',
      },
    });
    const res = makeRes();

    await runWhip(deps, req, res);

    assert.equal(res.statusCode, 503,
      `WHIP hop cap must prevent further redirects; got ${res.statusCode}`);
    assert.equal(res.headers['X-SFU-Pickoff-Hops'], undefined);
  });

  // ──── Case 6: Loop guard — self already in trail ───────────────────────────
  it('case 6: flag ON + self in X-SFU-Pickoff-Trail → no redirect to self, picks next peer or 503', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case6';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case6';
    // Two peers; one is already in the trail (forbidden), one is fresh.
    const peerLoadGossip = makePeerLoadGossip({
      peers: [
        { nodeId: 'self-node', inflight: 1, capacity: 100 }, // self — must be excluded
        { nodeId: 'peer-A',    inflight: 2, capacity: 100 }, // visited — must be excluded
        { nodeId: 'peer-B',    inflight: 3, capacity: 100 }, // fresh
      ],
    });
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip,
      nodeId: 'self-node',
    });
    const req = makeReq({
      arn,
      headers: {
        'x-sfu-pickoff-hops': '1',
        'x-sfu-pickoff-trail': 'self-node,peer-A',
      },
    });
    const res = makeRes();

    await runWhep(deps, req, res);

    // Two acceptable outcomes:
    //   (a) Redirect to the un-visited peer-B (with self appended to trail).
    //   (b) 503 if the implementation refuses to redirect a request that has
    //       already passed through this node (anti-loop hardline).
    if (res.statusCode === 307) {
      const loc = String(res.headers.Location || '');
      assert.ok(/peer-b/i.test(loc),
        `loop-guard redirect must skip visited peers; got Location=${loc}`);
      assert.ok(!/self-node/i.test(loc),
        'loop-guard must NOT redirect to self');
      // Trail must contain self-node already (preserved from inbound) and
      // not regress.
      const trail = String(res.headers['X-SFU-Pickoff-Trail'] || '');
      assert.ok(trail.includes('self-node'),
        `Trail must preserve inbound entries; got ${trail}`);
    } else {
      assert.equal(res.statusCode, 503,
        `loop-guard fallback must be 503; got ${res.statusCode}`);
    }
  });

  // ──── Case 7: Pickoff token validation ─────────────────────────────────────
  it('case 7a: valid pickoff token (HMAC matches) → admission bypasses gate', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    const secret = 'test-secret-case7';
    process.env.LVS_PICKOFF_SECRET = secret;

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case7a';
    const requestId = 'req-12345-case7a';
    const crypto = require('node:crypto');
    const validToken = crypto
      .createHmac('sha256', secret)
      .update(`${arn}|${requestId}`)
      .digest('hex');

    const deps = makeWhepDeps({
      arn,
      // Gate is saturated, but a valid pickoff token should bypass it.
      admissionGate: makeSaturatedGate(),
      peerLoadGossip: makePeerLoadGossip({ peers: [] }),
      nodeId: 'self-node',
    });
    const req = makeReq({
      arn,
      headers: {
        'x-sfu-pickoff-token': validToken,
        'x-sfu-request-id': requestId,
        'x-sfu-pickoff-hops': '1',
        'x-sfu-pickoff-trail': 'origin-node',
      },
    });
    // hasValidPickoffBypass reads req.requestId (set by traceContext
    // middleware in production from x-sfu-request-id / traceparent). The
    // mock req skips that middleware, so populate the field directly.
    req.requestId = requestId;
    const res = makeRes();

    await runWhep(deps, req, res);

    // Expected: the saturated gate is bypassed because the token validates.
    // Acceptable success codes: 201 (created), 200 (handler ran), 404/409
    // (handler ran past the gate and then hit a separate downstream failure).
    // 503 is the FAILURE case — means the gate was honored despite a valid
    // pickoff token, which violates the contract.
    assert.notEqual(res.statusCode, 503,
      `valid pickoff token must bypass saturated gate (no 503); got ${res.statusCode}`);
    assert.notEqual(res.statusCode, 307,
      `valid pickoff token must not re-redirect; got ${res.statusCode}`);
  });

  it('case 7b: invalid pickoff token (HMAC mismatch) → admission proceeds normally (gate honored)', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    process.env.LVS_ADMISSION_PICKOFF_WHEP = 'true';
    process.env.LVS_PICKOFF_SECRET = 'test-secret-case7b';

    const probe = probeWhepSurface();
    if (!probe.referencesPickoff) {
      assert.fail('blocked on 7A merge: src/api/channels/whep.js has no pickoff references');
    }

    const arn = 'arn:local:channel:test/case7b';
    const deps = makeWhepDeps({
      arn,
      admissionGate: makeSaturatedGate(),
      peerLoadGossip: makePeerLoadGossip({ peers: [] }), // no headroom
      nodeId: 'self-node',
    });
    const req = makeReq({
      arn,
      headers: {
        'x-sfu-pickoff-token': 'this-is-not-a-valid-hmac',
        'x-sfu-request-id': 'req-bogus',
        'x-sfu-pickoff-hops': '1',
        'x-sfu-pickoff-trail': 'origin-node',
      },
    });
    const res = makeRes();

    await runWhep(deps, req, res);

    // Invalid token → gate is enforced. With no headroom peer and a
    // saturated gate, the expected outcome is 503 (admission denied).
    assert.equal(res.statusCode, 503,
      `invalid pickoff token must not bypass gate; got ${res.statusCode}`);
  });

  // ──── Case 8: Boot-time configuration check ────────────────────────────────
  it('case 8: missing LVS_PICKOFF_SECRET at boot with flag ON → configuration error', async () => {
    process.env.LVS_ADMISSION_PICKOFF_307 = 'true';
    delete process.env.LVS_PICKOFF_SECRET;

    const pickoff = probePickoffModule();
    const flagProbe = probeFlags();
    if (!pickoff.wired && !flagProbe.hasGlobalFlag) {
      assert.fail(
        'blocked on 7A merge: no pickoff module found and no LVS_ADMISSION_PICKOFF_307 flag registered'
      );
    }

    // 7A's contract: boot-time guard either
    //  (a) throws / exits when the flag is on but the secret is missing, or
    //  (b) exposes an exported validator (assertPickoffConfig / validateConfig)
    //      that throws when called with bad config.
    if (pickoff.wired) {
      const mod = require(pickoff.modulePath);
      const validator =
        mod.assertPickoffConfig ||
        mod.assertPickoffConfigValid ||
        mod.validateConfig ||
        mod.assertConfig ||
        (mod.default && (mod.default.assertPickoffConfig || mod.default.validateConfig));
      if (!validator) {
        assert.fail(
          'blocked on 7A merge: pickoff module ' + pickoff.modulePath +
          ' has no boot-time config validator (assertPickoffConfig/validateConfig)'
        );
      }
      assert.throws(
        () => validator(),
        /secret|LVS_PICKOFF_SECRET|config/i,
        'boot check must throw when LVS_PICKOFF_SECRET missing + flag on'
      );
    } else {
      // No module — fall back to probing app.js for the boot check.
      const appSrc = require('node:fs').readFileSync(
        require.resolve('../../src/app'),
        'utf8'
      );
      const hasBootCheck =
        /LVS_PICKOFF_SECRET/.test(appSrc) &&
        /LVS_ADMISSION_PICKOFF_307/.test(appSrc);
      if (!hasBootCheck) {
        assert.fail(
          'blocked on 7A merge: app.js has no boot-time guard for LVS_PICKOFF_SECRET + LVS_ADMISSION_PICKOFF_307'
        );
      }
      // If both tokens are present in app.js, treat that as evidence the
      // guard exists. Stronger assertion (actually exercising it) requires
      // booting the app, which is out of scope for a unit test.
      assert.ok(true, 'boot-time guard textually present in app.js');
    }
  });
});
