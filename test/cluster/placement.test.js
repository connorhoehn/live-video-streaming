/**
 * Unit tests for the placement helper (`src/cluster/placement.js`) AND the
 * load-aware redirect branch in `ChannelRouter.claim()` (D1 / hub#1365).
 *
 * Covers:
 *   pickLeastLoadedPeer
 *     1. picks the lowest composite score
 *     2. excludes the `exclude` set (used by claim() to skip self)
 *     3. drops stale entries past `freshnessMs`
 *     4. drops peers above the CPU headroom ceiling
 *     5. deterministic tie-break by nodeId
 *     6. empty map → null
 *
 *   ChannelRouter.claim() placement branch
 *     7. flag OFF → no placement consult, falls through to legacy path
 *     8. flag ON + hopCount===0 + peer materially less loaded → returns
 *        { owned:false, redirect:<peer> }
 *     9. flag ON + hopCount>=MAX_PLACEMENT_HOPS → loop-avoided counter
 *        ticks + falls through to local claim
 *    10. flag ON + delta <= REDIRECT_MARGIN → no redirect, claims locally
 *    11. flag ON + peerLoadGossip not wired → no redirect, claims locally
 *    12. flag ON + chosen peer not in alive membership → no redirect,
 *        claims locally
 *    13. flag ON + selfScore===0 (no self sample) → no redirect, claims
 *        locally (delta is undefined)
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const ChannelRouter = require('../../src/cluster/ChannelRouter');
const { pickLeastLoadedPeer, composeLoadScore } = require('../../src/cluster/placement');

// ── pickLeastLoadedPeer ─────────────────────────────────────────────────────

describe('pickLeastLoadedPeer', () => {
  it('returns the lowest composite score', () => {
    const map = new Map([
      ['a', { egressBps: 10_000_000, sessionCount: 100, channelCount: 5, cpuPct: 50, ts: Date.now() }],
      ['b', { egressBps:    100_000, sessionCount:   1, channelCount: 1, cpuPct:  5, ts: Date.now() }],
      ['c', { egressBps:  5_000_000, sessionCount:  50, channelCount: 3, cpuPct: 30, ts: Date.now() }],
    ]);
    const r = pickLeastLoadedPeer({ peerLoadMap: map });
    assert.equal(r.nodeId, 'b');
  });

  it('honors the exclude set (self-exclusion)', () => {
    const map = new Map([
      ['self', { egressBps: 0, sessionCount: 0, channelCount: 0, cpuPct: 0, ts: Date.now() }],
      ['peer', { egressBps: 1_000_000, sessionCount: 10, channelCount: 1, cpuPct: 20, ts: Date.now() }],
    ]);
    const r = pickLeastLoadedPeer({ peerLoadMap: map, exclude: new Set(['self']) });
    assert.equal(r.nodeId, 'peer');
  });

  it('drops entries past freshnessMs', () => {
    const now = Date.now();
    const map = new Map([
      ['fresh', { egressBps: 500_000, sessionCount: 5, channelCount: 1, cpuPct: 10, ts: now }],
      ['stale', { egressBps:       0, sessionCount: 0, channelCount: 0, cpuPct:  0, ts: now - 60_000 }],
    ]);
    const r = pickLeastLoadedPeer({ peerLoadMap: map, freshnessMs: 15_000 });
    assert.equal(r.nodeId, 'fresh');
  });

  it('drops peers exceeding the CPU headroom ceiling', () => {
    const map = new Map([
      ['hot',  { egressBps: 0, sessionCount: 0, channelCount: 0, cpuPct: 99, ts: Date.now() }],
      ['cool', { egressBps: 1_000_000, sessionCount: 10, channelCount: 1, cpuPct: 30, ts: Date.now() }],
    ]);
    const r = pickLeastLoadedPeer({ peerLoadMap: map, minHeadroomPct: 5 });
    assert.equal(r.nodeId, 'cool');
  });

  it('tie-breaks by nodeId ascending', () => {
    const map = new Map([
      ['z', { egressBps: 1000, sessionCount: 0, channelCount: 0, cpuPct: 0, ts: Date.now() }],
      ['a', { egressBps: 1000, sessionCount: 0, channelCount: 0, cpuPct: 0, ts: Date.now() }],
      ['m', { egressBps: 1000, sessionCount: 0, channelCount: 0, cpuPct: 0, ts: Date.now() }],
    ]);
    const r = pickLeastLoadedPeer({ peerLoadMap: map });
    assert.equal(r.nodeId, 'a');
  });

  it('returns null for an empty map', () => {
    assert.equal(pickLeastLoadedPeer({ peerLoadMap: new Map() }), null);
  });
});

// ── composeLoadScore (sanity) ──────────────────────────────────────────────

describe('composeLoadScore', () => {
  it('returns 0 for null/empty entries', () => {
    assert.equal(composeLoadScore(null), 0);
    assert.equal(composeLoadScore({}), 0);
  });
  it('cpu dampener increases score', () => {
    const base = { egressBps: 1_000_000, sessionCount: 0, channelCount: 0 };
    const cool = composeLoadScore({ ...base, cpuPct: 0 });
    const hot  = composeLoadScore({ ...base, cpuPct: 90 });
    assert.ok(hot > cool * 4, 'cpu 90% should multiply score by ~5.5×');
  });
});

// ── ChannelRouter.claim() placement branch ─────────────────────────────────

function makeFakeRouter(localNodeId) {
  const handles = new Map();
  let v = 0;
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    isLocal(rid) { return handles.has(rid) && handles.get(rid).ownerNodeId === localNodeId; },
    async route(rid) {
      const h = handles.get(rid);
      return h ? { nodeId: h.ownerNodeId, isLocal: h.ownerNodeId === localNodeId } : null;
    },
    async claim(rid, opts = {}) {
      if (handles.has(rid) && handles.get(rid).ownerNodeId !== localNodeId) {
        throw new Error(`already owned by ${handles.get(rid).ownerNodeId}`);
      }
      v += 1;
      const handle = { resourceId: rid, ownerNodeId: localNodeId, version: v, claimedAt: Date.now(), metadata: opts.metadata || {} };
      handles.set(rid, handle);
      return handle;
    },
    async release(rid) { handles.delete(rid); },
    getAllResources() { return [...handles.values()]; },
    getOwnedResources() { return [...handles.values()].filter(h => h.ownerNodeId === localNodeId); },
  });
}

function makeFakeClusterManager(membersById) {
  const membership = new Map(Object.entries(membersById).map(([id, m]) => [
    id,
    { id, status: m.status || 'ALIVE', metadata: { tags: {} } },
  ]));
  return { getMembership: () => membership };
}

function makeRouter({
  nodeId = 'self',
  peerLoadMap = new Map(),
  members = { self: {}, peer: {} },
} = {}) {
  const router = makeFakeRouter(nodeId);
  const clusterManager = makeFakeClusterManager(members);
  const cr = new ChannelRouter({
    cluster: { router, clusterManager },
    nodeId,
    browserUrl: 'http://localhost:3001',
    iceTcpAddress: 'localhost:40001',
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
  });
  // No lease store — claim() skips lease race and only touches the
  // ResourceRouter; sufficient to verify the placement branch decision.
  cr.peerLoadGossip = {
    async getPeerLoadMap() { return peerLoadMap; },
  };
  return cr;
}

describe('ChannelRouter.claim() — placement-aware branch', () => {
  const ORIG_FLAG = process.env.LVS_PLACEMENT_AWARE_CLAIM;

  beforeEach(() => {
    delete process.env.LVS_PLACEMENT_AWARE_CLAIM;
  });
  afterEach(() => {
    if (ORIG_FLAG === undefined) delete process.env.LVS_PLACEMENT_AWARE_CLAIM;
    else process.env.LVS_PLACEMENT_AWARE_CLAIM = ORIG_FLAG;
  });

  it('flag OFF → claims locally without consulting peerLoadGossip', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'false';
    let consulted = false;
    const cr = makeRouter();
    cr.peerLoadGossip = {
      async getPeerLoadMap() { consulted = true; return new Map(); },
    };
    const r = await cr.claim('arn:flag-off');
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
    assert.equal(consulted, false, 'placement consult must be skipped when flag is off');
  });

  it('flag ON + hop=0 + materially-less-loaded peer → returns redirect', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const now = Date.now();
    const peerLoadMap = new Map([
      ['self', { egressBps: 10_000_000, sessionCount: 80, channelCount: 4, cpuPct: 60, ts: now }],
      ['peer', { egressBps:    50_000, sessionCount:  1, channelCount: 0, cpuPct:  5, ts: now }],
    ]);
    const cr = makeRouter({ peerLoadMap });
    const r = await cr.claim('arn:redirect', { hopCount: 0 });
    assert.equal(r.owned, false);
    assert.equal(r.redirect, 'peer');
  });

  it('flag ON + hop=1 → skips placement, ticks loop-avoided, claims locally', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const m = require('../../src/observability/cluster-metrics');
    const before = m.channelClaimRedirectLoopAvoidedTotal
      ? (await m.channelClaimRedirectLoopAvoidedTotal.get()).values[0].value
      : 0;
    const now = Date.now();
    // Peer IS materially less loaded, but the hop cap forces a local claim.
    const peerLoadMap = new Map([
      ['self', { egressBps: 10_000_000, sessionCount: 80, channelCount: 4, cpuPct: 60, ts: now }],
      ['peer', { egressBps:    50_000, sessionCount:  1, channelCount: 0, cpuPct:  5, ts: now }],
    ]);
    let consulted = false;
    const cr = makeRouter({ peerLoadMap });
    cr.peerLoadGossip = {
      async getPeerLoadMap() { consulted = true; return peerLoadMap; },
    };
    const r = await cr.claim('arn:hop-cap', { hopCount: 1 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
    assert.equal(consulted, false, 'hop-cap must skip the placement consult');
    if (m.channelClaimRedirectLoopAvoidedTotal) {
      const after = (await m.channelClaimRedirectLoopAvoidedTotal.get()).values[0].value;
      assert.ok(after > before, 'loop-avoided counter must tick');
    }
  });

  it('flag ON + delta <= REDIRECT_MARGIN → no redirect, claims locally', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const now = Date.now();
    // self vs peer: composite scores are within 5% — well under the
    // default 15% redirect margin. Should NOT redirect.
    const peerLoadMap = new Map([
      ['self', { egressBps: 1_000_000, sessionCount: 10, channelCount: 1, cpuPct: 20, ts: now }],
      ['peer', { egressBps:   980_000, sessionCount: 10, channelCount: 1, cpuPct: 20, ts: now }],
    ]);
    const cr = makeRouter({ peerLoadMap });
    const r = await cr.claim('arn:near-equal', { hopCount: 0 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
  });

  it('flag ON + peerLoadGossip not wired → no redirect', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const cr = makeRouter();
    cr.peerLoadGossip = null;
    const r = await cr.claim('arn:no-gossip', { hopCount: 0 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
  });

  it('flag ON + peer absent from membership → no redirect', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const now = Date.now();
    const peerLoadMap = new Map([
      ['self',  { egressBps: 10_000_000, sessionCount: 80, channelCount: 4, cpuPct: 60, ts: now }],
      ['ghost', { egressBps:    50_000, sessionCount:  1, channelCount: 0, cpuPct:  5, ts: now }],
    ]);
    // ghost is NOT in the membership map → placement abstains.
    const cr = makeRouter({ peerLoadMap, members: { self: {} } });
    const r = await cr.claim('arn:ghost-peer', { hopCount: 0 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
  });

  it('flag ON + no self sample → no redirect (single-pod / cold cluster)', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    // peerLoadMap has a peer but no self sample → can't compute delta → abstain.
    const peerLoadMap = new Map([
      ['peer', { egressBps: 50_000, sessionCount: 1, channelCount: 0, cpuPct: 5, ts: Date.now() }],
    ]);
    const cr = makeRouter({ peerLoadMap });
    const r = await cr.claim('arn:no-self', { hopCount: 0 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
  });

  it('flag ON + empty peer map → no redirect (single-pod cluster)', async () => {
    process.env.LVS_PLACEMENT_AWARE_CLAIM = 'true';
    const cr = makeRouter({ peerLoadMap: new Map() });
    const r = await cr.claim('arn:lonely', { hopCount: 0 });
    assert.equal(r.owned, true);
    assert.equal(r.ownerNodeId, 'self');
  });
});
