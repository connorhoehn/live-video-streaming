/**
 * Unit tests for src/api/debug/cluster-membership.js — live distributed-core
 * membership snapshot endpoint.
 *
 * The handler is the operator's view into "is the peer absent or DEAD,
 * when last seen, is metadata.address stale from a prior incarnation".
 * Built 2026-05-13 to replace SSH-and-attach-a-node-inspector during
 * gossip-instability diagnosis (see source header comment). These tests
 * pin the envelope shape, the 503 guard when the adapter isn't ready,
 * the failure-detector exposure, and the sort/null defaults the operator
 * sees in the JSON response.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../../../src/api/debug/cluster-membership');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeReq() {
  return {};
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  return {
    status(c) {
      statusCode = c;
      return this;
    },
    json(d) {
      body = d;
      return this;
    },
    get _status() {
      return statusCode;
    },
    get _body() {
      return body;
    },
  };
}

// Build a fake _clusterAdapter shape matching what cluster-membership.js
// reaches into:
//   ca.nodeId
//   ca._cluster.clusterManager.getMembership()  -> iterable [id, info]
//   ca._cluster.clusterManager.failureDetector  -> {config:{heartbeatMs, deadTimeoutMs}}
function makeAdapter({ nodeId = 'sfu-1', members = [], failureDetector = null } = {}) {
  const map = new Map(members);
  return {
    nodeId,
    _cluster: {
      clusterManager: {
        getMembership: () => map,
        failureDetector,
      },
    },
  };
}

// ---------------------------------------------------------------
// Tests
// ---------------------------------------------------------------

describe('GET /api/debug/cluster-membership', () => {
  let savedEnv;
  beforeEach(() => {
    savedEnv = { ...process.env };
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    for (const k of Object.keys(savedEnv)) {
      process.env[k] = savedEnv[k];
    }
  });

  // ---------------- 503 / unavailability path ----------------

  it('503 when _clusterAdapter missing entirely', () => {
    const res = makeRes();
    handler({ _clusterAdapter: undefined })(makeReq(), res);
    assert.equal(res._status, 503);
    assert.deepEqual(res._body, {
      error: 'clusterAdapter not initialized (legacy mode?)',
    });
  });

  it('503 when _clusterAdapter present but ._cluster missing', () => {
    const res = makeRes();
    handler({ _clusterAdapter: { nodeId: 'sfu-bare' } })(makeReq(), res);
    assert.equal(res._status, 503);
    assert.equal(
      res._body.error,
      'clusterAdapter not initialized (legacy mode?)'
    );
  });

  it('503 when _clusterAdapter is falsy (null)', () => {
    const res = makeRes();
    handler({ _clusterAdapter: null })(makeReq(), res);
    assert.equal(res._status, 503);
  });

  // ---------------- Happy path envelope ----------------

  it('200 with full envelope: localNodeId / localPodIp / now / memberCount / members / failureDetector', () => {
    process.env.POD_IP = '10.0.7.42';
    const now = Date.now();
    const deps = {
      _clusterAdapter: makeAdapter({
        nodeId: 'sfu-A',
        members: [
          [
            'sfu-A',
            {
              status: 'ALIVE',
              version: 7,
              lastSeen: now - 100,
              metadata: { address: '10.0.7.42', port: 7910 },
              suspectTimeout: 30000,
            },
          ],
        ],
        failureDetector: { config: { heartbeatMs: 1000, deadTimeoutMs: 30000 } },
      }),
    };

    const res = makeRes();
    handler(deps)(makeReq(), res);

    assert.equal(res._status, 200, 'happy path must return 200');
    const body = res._body;
    assert.equal(body.localNodeId, 'sfu-A');
    assert.equal(body.localPodIp, '10.0.7.42');
    assert.equal(typeof body.now, 'number');
    assert.equal(body.memberCount, 1);
    assert.equal(body.members.length, 1);
    assert.deepEqual(body.failureDetector, {
      heartbeatMs: 1000,
      deadTimeoutMs: 30000,
    });
  });

  it('localPodIp is null when POD_IP env unset', () => {
    delete process.env.POD_IP;
    const deps = {
      _clusterAdapter: makeAdapter({ nodeId: 'sfu-x', members: [] }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.localPodIp, null);
  });

  it('memberCount = 0 and members = [] when membership empty', () => {
    const deps = {
      _clusterAdapter: makeAdapter({ members: [] }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.memberCount, 0);
    assert.deepEqual(res._body.members, []);
  });

  // ---------------- Per-member fields ----------------

  it('ageMs = now - lastSeen when lastSeen is a number', () => {
    const t = Date.now();
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-1', { status: 'ALIVE', lastSeen: t - 2500 }]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const m = res._body.members[0];
    assert.equal(m.lastSeen, t - 2500);
    // ageMs is now - lastSeen evaluated inside the handler; allow tight
    // bound since handler captures `Date.now()` once and uses it for both
    // `now` and `ageMs`.
    assert.equal(m.ageMs, res._body.now - m.lastSeen);
    assert.ok(m.ageMs >= 2500, `ageMs should be ≥ 2500 (got ${m.ageMs})`);
  });

  it('lastSeen + ageMs both null when info.lastSeen missing', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-1', { status: 'ALIVE' }]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const m = res._body.members[0];
    assert.equal(m.lastSeen, null);
    assert.equal(m.ageMs, null);
  });

  it('lastSeen + ageMs both null when info.lastSeen is non-numeric (string)', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-1', { status: 'ALIVE', lastSeen: '2026-06-07T11:00Z' }]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const m = res._body.members[0];
    assert.equal(m.lastSeen, null, 'string lastSeen must coerce to null');
    assert.equal(m.ageMs, null);
  });

  it('status / version / metadata / suspectTimeout default to null when absent', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-1', {}]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const m = res._body.members[0];
    assert.equal(m.id, 'sfu-1');
    assert.equal(m.status, null);
    assert.equal(m.version, null);
    assert.equal(m.metadata, null);
    assert.equal(m.suspectTimeout, null);
  });

  it('preserves full metadata object (including nested address/port)', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [
          [
            'sfu-1',
            {
              status: 'ALIVE',
              metadata: {
                address: '10.1.2.3',
                port: 7910,
                tags: { region: 'us-east-1', zone: 'a' },
              },
            },
          ],
        ],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const m = res._body.members[0];
    assert.deepEqual(m.metadata, {
      address: '10.1.2.3',
      port: 7910,
      tags: { region: 'us-east-1', zone: 'a' },
    });
  });

  it('exposes DEAD status verbatim (not coerced)', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-zombie', { status: 'DEAD', lastSeen: Date.now() - 60000 }]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.members[0].status, 'DEAD');
  });

  it('exposes suspectTimeout numeric value verbatim', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        members: [['sfu-1', { status: 'SUSPECT', suspectTimeout: 12500 }]],
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.members[0].suspectTimeout, 12500);
  });

  // ---------------- Sort order ----------------

  it('members array sorted alphabetically by id (stable across re-orderings)', () => {
    const members = [
      ['sfu-charlie', { status: 'ALIVE' }],
      ['sfu-alpha', { status: 'ALIVE' }],
      ['sfu-bravo', { status: 'ALIVE' }],
      ['sfu-zulu', { status: 'ALIVE' }],
    ];
    const deps = { _clusterAdapter: makeAdapter({ members }) };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    const ids = res._body.members.map((m) => m.id);
    assert.deepEqual(ids, ['sfu-alpha', 'sfu-bravo', 'sfu-charlie', 'sfu-zulu']);
  });

  // ---------------- failureDetector shape ----------------

  it('failureDetector is null when cm.failureDetector absent', () => {
    const deps = {
      _clusterAdapter: makeAdapter({ failureDetector: null }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.failureDetector, null);
  });

  it('failureDetector exposes config.heartbeatMs + config.deadTimeoutMs', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        failureDetector: { config: { heartbeatMs: 500, deadTimeoutMs: 15000 } },
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.deepEqual(res._body.failureDetector, {
      heartbeatMs: 500,
      deadTimeoutMs: 15000,
    });
  });

  it('failureDetector with config.heartbeatMs missing yields null for that field', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        failureDetector: { config: { deadTimeoutMs: 15000 } },
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.equal(res._body.failureDetector.heartbeatMs, null);
    assert.equal(res._body.failureDetector.deadTimeoutMs, 15000);
  });

  it('failureDetector with no config at all yields both fields null', () => {
    const deps = {
      _clusterAdapter: makeAdapter({
        failureDetector: {}, // no .config
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);
    assert.deepEqual(res._body.failureDetector, {
      heartbeatMs: null,
      deadTimeoutMs: null,
    });
  });

  // ---------------- Error path (catch arm) ----------------

  it('500 with {error, stack} when getMembership() throws', () => {
    const ca = {
      nodeId: 'sfu-boom',
      _cluster: {
        clusterManager: {
          getMembership() {
            throw new Error('cm broke');
          },
          failureDetector: null,
        },
      },
    };
    const res = makeRes();
    handler({ _clusterAdapter: ca })(makeReq(), res);
    assert.equal(res._status, 500);
    assert.equal(res._body.error, 'cm broke');
    assert.ok(typeof res._body.stack === 'string' && res._body.stack.length > 0);
  });

  it('500 catches synchronous throw from clusterManager access', () => {
    const ca = {
      nodeId: 'sfu-boom',
      _cluster: {
        get clusterManager() {
          throw new Error('cm getter blew');
        },
      },
    };
    const res = makeRes();
    handler({ _clusterAdapter: ca })(makeReq(), res);
    assert.equal(res._status, 500);
    assert.equal(res._body.error, 'cm getter blew');
  });

  // ---------------- Multi-member realistic snapshot ----------------

  it('realistic 3-pod snapshot exposes everything the operator needs in one go', () => {
    process.env.POD_IP = '10.0.0.1';
    const now = Date.now();
    const deps = {
      _clusterAdapter: makeAdapter({
        nodeId: 'sfu-0',
        members: [
          [
            'sfu-0',
            {
              status: 'ALIVE',
              version: 12,
              lastSeen: now - 200,
              metadata: { address: '10.0.0.1', port: 7910 },
              suspectTimeout: 30000,
            },
          ],
          [
            'sfu-1',
            {
              status: 'SUSPECT',
              version: 8,
              lastSeen: now - 8000,
              metadata: { address: '10.0.0.2', port: 7910 },
              suspectTimeout: 30000,
            },
          ],
          [
            'sfu-2',
            {
              status: 'DEAD',
              version: 4,
              lastSeen: now - 65000,
              metadata: { address: '10.0.0.3', port: 7910 },
              suspectTimeout: 30000,
            },
          ],
        ],
        failureDetector: { config: { heartbeatMs: 1000, deadTimeoutMs: 30000 } },
      }),
    };
    const res = makeRes();
    handler(deps)(makeReq(), res);

    assert.equal(res._status, 200);
    const body = res._body;
    assert.equal(body.memberCount, 3);
    assert.deepEqual(
      body.members.map((m) => ({ id: m.id, status: m.status })),
      [
        { id: 'sfu-0', status: 'ALIVE' },
        { id: 'sfu-1', status: 'SUSPECT' },
        { id: 'sfu-2', status: 'DEAD' },
      ],
      'members must be sorted ALPHABETIC by id (not by status)'
    );
    // The DEAD member's ageMs gives the operator the "how long has this
    // peer been gone" answer at a glance — that's the whole point of the
    // endpoint.
    const dead = body.members.find((m) => m.id === 'sfu-2');
    assert.ok(dead.ageMs >= 65000, `DEAD member ageMs should be ≥ 65000 (got ${dead.ageMs})`);
  });
});
