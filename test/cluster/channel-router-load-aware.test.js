/**
 * Unit tests for the load-aware ChannelRouter.claim() agent 6A is building.
 *
 * Today's contract: `claim(arn)` → `{ owned, ownerNodeId }`.
 * 6A's contract:    `claim(arn, { hopCount, req })`
 *                  → `{ owned, ownerNodeId, redirect? }`, gated behind the
 *                    `LVS_PLACEMENT_AWARE_CLAIM=true` env flag and consulting
 *                    `pickLeastLoadedPeer({ peerLoadMap, ... })` from the new
 *                    `src/cluster/placement.js` module to decide whether to
 *                    redirect to a less-loaded peer before taking the lease.
 *
 * Constants (from `src/utils/constants.js`):
 *   - REDIRECT_MARGIN       — load delta required before redirecting; uniform
 *                             load (all peers within this margin) means no
 *                             redirect.
 *   - MAX_PLACEMENT_HOPS    — loop-cap on placement redirects; once hopCount
 *                             reaches this, skip placement entirely.
 *   - PLACEMENT_HOP_HEADER  — request header the gateway uses to forward
 *                             hopCount across pods.
 *
 * Coverage (claim() behavior):
 *   1. Flag OFF (default) → same shape as today's claim(); no peer-load read.
 *   2. Flag ON + 2+ peers + self heaviest → `{ owned: false, redirect: <best> }`.
 *   3. Flag ON + cold cluster (empty peer-load) → fall through to local claim.
 *   4. Flag ON + uniform load (within REDIRECT_MARGIN) → no redirect.
 *   5. Flag ON + hopCount=1 → skip placement, local claim (loop-cap honored).
 *   6. Flag ON + single-pod cluster (only self in peer-load) → no redirect.
 *   7. Flag ON + peerLoadGossip read throws → defensive fallback to local
 *      claim, no throw upstream.
 *
 * If 6A's source changes are not on disk in this worktree, every spec case
 * registers a fail-clean test carrying `blocked on 6A merge` so the runner
 * exits non-zero and a reader sees exactly which contract is blocked.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const path = require('node:path');
const fs = require('node:fs');

const PLACEMENT_PATH = path.resolve(__dirname, '..', '..', 'src', 'cluster', 'placement.js');
const CONSTANTS_PATH = path.resolve(__dirname, '..', '..', 'src', 'utils', 'constants.js');
const ROUTER_PATH = path.resolve(__dirname, '..', '..', 'src', 'cluster', 'ChannelRouter.js');

// Detect whether 6A's contract is on disk. We require:
//   - src/cluster/placement.js with pickLeastLoadedPeer export
//   - constants.js with REDIRECT_MARGIN / MAX_PLACEMENT_HOPS /
//     PLACEMENT_HOP_HEADER exports
//   - ChannelRouter.claim that accepts a second options arg (length >= 2)
let placement = null;
let constants = null;
let ChannelRouter = null;
let loadError = null;
try {
  if (!fs.existsSync(PLACEMENT_PATH)) {
    loadError = new Error(`placement.js missing at ${PLACEMENT_PATH}`);
  } else {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    placement = require(PLACEMENT_PATH);
    // eslint-disable-next-line global-require, import/no-dynamic-require
    constants = require(CONSTANTS_PATH);
    // eslint-disable-next-line global-require, import/no-dynamic-require
    ChannelRouter = require(ROUTER_PATH);
    if (typeof placement.pickLeastLoadedPeer !== 'function') {
      loadError = new Error('placement.pickLeastLoadedPeer is not a function');
    } else if (
      constants.REDIRECT_MARGIN === undefined
      || constants.MAX_PLACEMENT_HOPS === undefined
      || constants.PLACEMENT_HOP_HEADER === undefined
    ) {
      loadError = new Error(
        'constants.js missing REDIRECT_MARGIN / MAX_PLACEMENT_HOPS / PLACEMENT_HOP_HEADER',
      );
    }
  }
} catch (err) {
  loadError = err;
}

const BLOCKED_MSG = 'blocked on 6A merge — load-aware claim() contract not yet on disk';
const SPEC_CASES = [
  'flag OFF (default): claim() identical to today\'s shape — no peer-load consult',
  'flag ON + 2+ peers + self heaviest: returns { owned: false, redirect: <best> }',
  'flag ON + cold cluster (peer-load empty): falls through to local claim',
  'flag ON + uniform load (within REDIRECT_MARGIN): no redirect, local claim',
  'flag ON + hopCount=1: skips placement, goes straight to local claim',
  'flag ON + single-pod cluster: no redirect (only self in peer-load map)',
  'flag ON + peer-load read throws: defensive fallback to local claim',
];

if (!placement || !ChannelRouter || !constants) {
  describe('ChannelRouter.claim() — load-aware (placement-aware)', () => {
    for (const name of SPEC_CASES) {
      it(name, () => {
        assert.fail(
          `${BLOCKED_MSG}${loadError ? ` (${loadError.message})` : ''}`,
        );
      });
    }
  });
  return;
}

// ── mocks (parallel to test/cluster/channel-router.test.js) ────────────────

// Minimal in-memory LeaseStore — the wire shape RedisLeaseStore implements.
function makeMemoryLeaseStore() {
  const store = new Map();
  return {
    _store: store,
    async tryClaim(key, { owner, expiresAt }) {
      const cur = store.get(key);
      if (cur && cur.expiresAt > Date.now()) return false;
      store.set(key, { owner, expiresAt });
      return true;
    },
    async renewIfOwner(key, owner, newExpiresAt) {
      const cur = store.get(key);
      if (!cur || cur.owner !== owner) {
        const err = new Error('lease lost'); err.code = 'LEASE_LOST'; throw err;
      }
      cur.expiresAt = newExpiresAt;
    },
    async releaseIfOwner(key, owner) {
      const cur = store.get(key);
      if (cur && cur.owner === owner) store.delete(key);
    },
  };
}

// Stand-in for ResourceRouter (entity-registry router). Plain object, only
// the methods ChannelRouter.claim()'s local path reads.
class FakeResourceRouter extends EventEmitter {
  constructor(localNodeId) {
    super();
    this.localNodeId = localNodeId;
    this._byId = new Map();
    this._versionCounter = 0;
  }
  isLocal(resourceId) {
    const h = this._byId.get(resourceId);
    return !!h && h.ownerNodeId === this.localNodeId;
  }
  async claim(resourceId, options = {}) {
    if (this._byId.has(resourceId)) {
      throw new Error(`Resource ${resourceId} already owned`);
    }
    this._versionCounter += 1;
    const handle = {
      resourceId,
      ownerNodeId: this.localNodeId,
      metadata: options.metadata || {},
      claimedAt: Date.now(),
      version: this._versionCounter,
    };
    this._byId.set(resourceId, handle);
    this.emit('resource:claimed', handle);
    return handle;
  }
  async release(resourceId) {
    const handle = this._byId.get(resourceId);
    if (!handle) return;
    this._byId.delete(resourceId);
    this.emit('resource:released', handle);
  }
  async route(resourceId) {
    const handle = this._byId.get(resourceId);
    if (!handle) return null;
    return { nodeId: handle.ownerNodeId, address: 'x', port: 0, isLocal: handle.ownerNodeId === this.localNodeId };
  }
  getAllResources() { return [...this._byId.values()]; }
  getOwnedResources() {
    return [...this._byId.values()].filter((h) => h.ownerNodeId === this.localNodeId);
  }
}

function makeFakeCluster(localNodeId, peers = {}) {
  const router = new FakeResourceRouter(localNodeId);
  const membership = new Map();
  membership.set(localNodeId, {
    id: localNodeId, status: 'ALIVE', lastSeen: Date.now(), version: 1,
    metadata: { tags: {} },
  });
  for (const [id, meta] of Object.entries(peers)) {
    membership.set(id, {
      id, status: meta.status || 'ALIVE', lastSeen: Date.now(), version: 1,
      metadata: { tags: { browserUrl: meta.browserUrl, iceTcpAddress: meta.iceTcpAddress } },
    });
  }
  const clusterManager = { getMembership: () => membership, localNodeId };
  return { router, clusterManager };
}

// peerLoadGossip stand-in. claim() will call .getPeerLoadMap() (async) — that
// matches PeerLoadGossip's real surface in src/cluster/peerLoad.js. The
// fixed-map variant returns a snapshot; the throw variant simulates a Redis
// outage so we can verify defensive fallback.
function makePeerLoadGossip(map) {
  return {
    async getPeerLoadMap() {
      return map instanceof Map ? map : new Map(Object.entries(map || {}));
    },
  };
}
function makeThrowingPeerLoadGossip() {
  return {
    async getPeerLoadMap() {
      throw new Error('redis connection refused');
    },
  };
}

const silentLogger = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
};

// ── flag plumbing ──────────────────────────────────────────────────────────

const FLAG_VAR = 'LVS_PLACEMENT_AWARE_CLAIM';
let savedFlag;
function setFlag(value) {
  if (value === undefined) {
    delete process.env[FLAG_VAR];
  } else {
    process.env[FLAG_VAR] = value;
  }
}

// ── tests ──────────────────────────────────────────────────────────────────

describe('ChannelRouter.claim() — load-aware (placement-aware)', () => {
  let cluster;
  let leaseStore;

  beforeEach(() => {
    savedFlag = process.env[FLAG_VAR];
    cluster = makeFakeCluster('sfu1', {
      sfu2: { browserUrl: 'http://10.0.0.2:3001', iceTcpAddress: '10.0.0.2:40011' },
      sfu3: { browserUrl: 'http://10.0.0.3:3001', iceTcpAddress: '10.0.0.3:40011' },
    });
    leaseStore = makeMemoryLeaseStore();
  });

  afterEach(() => {
    setFlag(savedFlag);
  });

  function makeRouter({ peerLoadGossip } = {}) {
    return new ChannelRouter({
      cluster,
      leaseStore,
      nodeId: 'sfu1',
      browserUrl: 'http://localhost:3931',
      iceTcpAddress: 'localhost:40031',
      ttlMs: 15000,
      peerLoadGossip: peerLoadGossip || null,
      logger: silentLogger,
    });
  }

  it(SPEC_CASES[0], async () => {
    // Flag OFF — every other parameter (peer-load shows self as heaviest)
    // would normally trigger a redirect. With the flag off we should still
    // take the local claim.
    setFlag(undefined);
    const peerLoadGossip = makePeerLoadGossip(new Map([
      ['sfu1', { egressBps: 9_000_000, cpuPct: 90, ts: Date.now() }],
      ['sfu2', { egressBps: 500_000, cpuPct: 5, ts: Date.now() }],
      ['sfu3', { egressBps: 600_000, cpuPct: 8, ts: Date.now() }],
    ]));
    let readCount = 0;
    const origRead = peerLoadGossip.getPeerLoadMap.bind(peerLoadGossip);
    peerLoadGossip.getPeerLoadMap = async () => { readCount += 1; return origRead(); };

    const cr = makeRouter({ peerLoadGossip });
    const result = await cr.claim('arn:flag-off', { hopCount: 0, req: {} });

    assert.equal(result.owned, true);
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
    assert.equal(readCount, 0, 'peer-load must NOT be read when flag is off');
  });

  it(SPEC_CASES[1], async () => {
    // Flag ON; self is the heaviest pod by a wide margin. sfu3 is the
    // lightest. Expect a redirect to sfu3 with owned=false and no lease
    // taken locally.
    setFlag('true');
    const peerLoadGossip = makePeerLoadGossip(new Map([
      ['sfu1', { egressBps: 9_000_000, cpuPct: 85, ts: Date.now() }],
      ['sfu2', { egressBps: 3_000_000, cpuPct: 40, ts: Date.now() }],
      ['sfu3', { egressBps: 500_000, cpuPct: 10, ts: Date.now() }],
    ]));
    const cr = makeRouter({ peerLoadGossip });
    const result = await cr.claim('arn:heavy-self', { hopCount: 0, req: {} });

    assert.equal(result.owned, false, 'self heaviest → must not own locally');
    assert.equal(result.redirect, 'sfu3', 'must redirect to least-loaded peer');
    // Lease store should be untouched because we never attempted a local
    // claim — the placement step short-circuited before LeasedKVLock.
    assert.equal(leaseStore._store.has('arn:heavy-self'), false,
      'no lease should be taken on a redirect');
  });

  it(SPEC_CASES[2], async () => {
    // Flag ON, cold cluster — peer-load gossip returns an empty map (Redis
    // just came up, no pod has published yet). Expect fall-through to local
    // claim with owned=true.
    setFlag('true');
    const peerLoadGossip = makePeerLoadGossip(new Map());
    const cr = makeRouter({ peerLoadGossip });
    const result = await cr.claim('arn:cold', { hopCount: 0, req: {} });

    assert.equal(result.owned, true);
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
  });

  it(SPEC_CASES[3], async () => {
    // Flag ON; every peer within REDIRECT_MARGIN of the others. Expect
    // local claim — placement-aware claim must not flap on noise.
    setFlag('true');
    const { REDIRECT_MARGIN } = constants;
    // Construct loads such that the spread between min and max is strictly
    // less than REDIRECT_MARGIN. Use egressBps as the dominant axis since
    // that's what peerLoadProvider() reduces to.
    const base = 1_000_000;
    const within = Math.max(1, Math.floor(REDIRECT_MARGIN / 2) - 1);
    const peerLoadGossip = makePeerLoadGossip(new Map([
      ['sfu1', { egressBps: base, cpuPct: 30, ts: Date.now() }],
      ['sfu2', { egressBps: base + within, cpuPct: 30, ts: Date.now() }],
      ['sfu3', { egressBps: base - within, cpuPct: 30, ts: Date.now() }],
    ]));
    const cr = makeRouter({ peerLoadGossip });
    const result = await cr.claim('arn:uniform', { hopCount: 0, req: {} });

    assert.equal(result.owned, true, 'uniform load → local claim');
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
  });

  it(SPEC_CASES[4], async () => {
    // Flag ON, hopCount=1 (≥ MAX_PLACEMENT_HOPS in 6A's intended config).
    // Even though peer-load says we are the worst pick, the loop-cap MUST
    // pin us to a local claim so a redirect chain cannot bounce a request
    // indefinitely.
    setFlag('true');
    const { MAX_PLACEMENT_HOPS } = constants;
    const peerLoadGossip = makePeerLoadGossip(new Map([
      ['sfu1', { egressBps: 9_000_000, cpuPct: 85, ts: Date.now() }],
      ['sfu2', { egressBps: 500_000, cpuPct: 10, ts: Date.now() }],
    ]));
    let readCount = 0;
    const orig = peerLoadGossip.getPeerLoadMap.bind(peerLoadGossip);
    peerLoadGossip.getPeerLoadMap = async () => { readCount += 1; return orig(); };

    const cr = makeRouter({ peerLoadGossip });
    // hopCount must be ≥ MAX_PLACEMENT_HOPS to trip the loop-cap. The spec
    // names "hopCount=1" for the canonical small-config case but the real
    // guard is "≥ MAX_PLACEMENT_HOPS"; we test both shapes by picking the
    // larger of (1, MAX_PLACEMENT_HOPS).
    const hopCount = Math.max(1, MAX_PLACEMENT_HOPS);
    const result = await cr.claim('arn:hop-cap', { hopCount, req: {} });

    assert.equal(result.owned, true, 'hop-cap honored → local claim');
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
    assert.equal(readCount, 0,
      'peer-load must NOT be read once hop-cap is reached');
  });

  it(SPEC_CASES[5], async () => {
    // Flag ON, single-pod cluster — only self in the peer-load map. No peer
    // to redirect to, so must take a local claim.
    setFlag('true');
    const peerLoadGossip = makePeerLoadGossip(new Map([
      ['sfu1', { egressBps: 9_000_000, cpuPct: 85, ts: Date.now() }],
    ]));
    const cr = makeRouter({ peerLoadGossip });
    const result = await cr.claim('arn:single-pod', { hopCount: 0, req: {} });

    assert.equal(result.owned, true);
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
  });

  it(SPEC_CASES[6], async () => {
    // Flag ON, peer-load read throws (Redis blip). Defensive fallback must
    // produce a local claim with no upstream throw.
    setFlag('true');
    const peerLoadGossip = makeThrowingPeerLoadGossip();
    const cr = makeRouter({ peerLoadGossip });

    let result;
    await assert.doesNotReject(async () => {
      result = await cr.claim('arn:throwy', { hopCount: 0, req: {} });
    }, 'claim() must not surface peer-load read errors');

    assert.equal(result.owned, true, 'defensive fallback → local claim');
    assert.equal(result.ownerNodeId, 'sfu1');
    assert.equal(result.redirect, undefined);
  });
});
