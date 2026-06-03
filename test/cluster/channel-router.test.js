/**
 * Unit tests for src/cluster/ChannelRouter.js — wraps dcore ResourceRouter +
 * RedisLeaseStore to expose IVS-parity channel-routing semantics.
 *
 * Covers:
 *   1. claim → we are owner; resolveRoute returns local URLs + iceTcpAddress.
 *   2. Foreign-claimed channel → resolveRoute returns the foreign owner's
 *      browserUrl/iceTcpAddress derived from membership.metadata.tags.
 *   3. release → re-claim succeeds (round-trip through the lease layer).
 *   4. etag flips when ownership changes (version bump + ownerNodeId change).
 *   5. Topology view returns per-pod ownedChannel counts + tag-derived URLs.
 *   6. Event emission — 'ownership.gained' on local claim, 'ownership.lost'
 *      on lease loss.
 *
 * The dcore Cluster facade is mocked with the minimum surface ChannelRouter
 * reads: clusterManager.getMembership(), router.claim/release/route/
 * isLocal/getAllResources, and the router event-emitter pass-through.
 */

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const ChannelRouter = require('../../src/cluster/ChannelRouter');

// ── mocks ───────────────────────────────────────────────────────────────────

// Minimal in-memory LeaseStore — the wire shape RedisLeaseStore implements.
// Map keys are raw lock keys (no prefix since ChannelRouter uses one store).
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

// Stand-in for ResourceRouter — implements the methods ChannelRouter reads
// (isLocal, claim, release, route, getAllResources) AND extends EventEmitter
// so 'resource:claimed' / 'resource:transferred' / 'resource:released' wire
// through.
class FakeResourceRouter extends EventEmitter {
  constructor(localNodeId) {
    super();
    this.localNodeId = localNodeId;
    this._byId = new Map(); // resourceId -> handle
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
    // Fire the registry event so the router-side listener wires through.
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
  // Helper for tests: simulate a peer claim observed via gossip. Does NOT
  // re-fire resource:claimed (ChannelRouter listens for that, but the wire
  // payload here is enough for the assertions we run).
  _injectForeignClaim(resourceId, ownerNodeId) {
    this._versionCounter += 1;
    const handle = {
      resourceId,
      ownerNodeId,
      metadata: {},
      claimedAt: Date.now(),
      version: this._versionCounter,
    };
    this._byId.set(resourceId, handle);
    return handle;
  }
  _setOwner(resourceId, newOwnerNodeId) {
    const handle = this._byId.get(resourceId);
    if (!handle) return null;
    const prev = { ...handle };
    handle.ownerNodeId = newOwnerNodeId;
    this._versionCounter += 1;
    handle.version = this._versionCounter;
    this.emit('resource:transferred', handle, prev);
    return handle;
  }
}

function makeFakeCluster(localNodeId, peers = {}) {
  const router = new FakeResourceRouter(localNodeId);
  const membership = new Map();
  // Local node entry — ChannelRouter prefers its own constructor-supplied
  // browserUrl/iceTcpAddress for the local node anyway, so the empty tags
  // here only matter for getTopology which honors the local override.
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

// ── tests ───────────────────────────────────────────────────────────────────

describe('ChannelRouter', () => {
  let cluster;
  let leaseStore;
  let cr;

  beforeEach(() => {
    cluster = makeFakeCluster('sfu1', {
      sfu2: { browserUrl: 'http://10.0.0.2:3001', iceTcpAddress: '10.0.0.2:40011' },
    });
    leaseStore = makeMemoryLeaseStore();
    cr = new ChannelRouter({
      cluster,
      leaseStore,
      nodeId: 'sfu1',
      browserUrl: 'http://localhost:3931',
      iceTcpAddress: 'localhost:40031',
      ttlMs: 15000,
      // Silence pino during the test run; the test runner pipes everything
      // to its own report and a pino child here just adds noise.
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });
  });

  describe('constructor', () => {
    it('requires cluster', () => {
      assert.throws(() => new ChannelRouter({ nodeId: 'x' }), /cluster/);
    });
    it('requires nodeId', () => {
      assert.throws(() => new ChannelRouter({ cluster }), /nodeId/);
    });
  });

  describe('claim()', () => {
    it('owns the channel on success and exposes self as owner', async () => {
      const result = await cr.claim('arn:test:foo');
      assert.equal(result.owned, true);
      assert.equal(result.ownerNodeId, 'sfu1');
      const owner = await cr.getOwnerNodeId('arn:test:foo');
      assert.equal(owner, 'sfu1');
    });

    it('emits ownership.gained on local claim', async () => {
      let gained = null;
      cr.on('ownership.gained', (arn) => { gained = arn; });
      await cr.claim('arn:test:event');
      assert.equal(gained, 'arn:test:event');
    });

    it('is idempotent for already-owned channels', async () => {
      await cr.claim('arn:test:bar');
      const second = await cr.claim('arn:test:bar');
      assert.equal(second.owned, true);
      assert.equal(second.ownerNodeId, 'sfu1');
    });

    it('returns owned=false when a peer already holds the lease', async () => {
      // Pre-seed the lease store with a foreign owner whose lease is live.
      leaseStore._store.set('arn:test:foreign', {
        owner: 'sfu2:arn:test:foreign',
        expiresAt: Date.now() + 60000,
      });
      // Also pre-seed the entity registry so the resolveOwner branch works.
      cluster.router._injectForeignClaim('channels:arn:test:foreign', 'sfu2');
      const r = await cr.claim('arn:test:foreign');
      assert.equal(r.owned, false);
      assert.equal(r.ownerNodeId, 'sfu2');
    });
  });

  describe('resolveRoute()', () => {
    it('returns full URLs + ICE TCP for locally-owned channel', async () => {
      await cr.claim('arn:abc');
      const route = cr.resolveRoute('arn:abc');
      assert.ok(route, 'expected a RouteResponse');
      assert.equal(route.arn, 'arn:abc');
      assert.equal(route.ownerNodeId, 'sfu1');
      assert.equal(route.whipUrl, 'http://localhost:3931/api/channels/arn%3Aabc/whip');
      assert.equal(route.whepUrl, 'http://localhost:3931/api/channels/arn%3Aabc/whep');
      assert.equal(route.wsUrl, 'ws://localhost:3931/api/channels/arn%3Aabc/ws');
      assert.equal(route.iceTcpAddress, 'localhost:40031');
      assert.match(route.etag, /^sfu1:\d+$/);
      // ISO8601 timestamps
      assert.ok(!Number.isNaN(Date.parse(route.claimedAt)));
      assert.ok(!Number.isNaN(Date.parse(route.leaseExpiresAt)));
    });

    it('returns peer URLs from membership.metadata.tags for foreign claims', async () => {
      // A foreign claim with browserUrl + iceTcpAddress stamped in gossip.
      cluster.router._injectForeignClaim('channels:arn:peer', 'sfu2');
      const route = cr.resolveRoute('arn:peer');
      assert.ok(route);
      assert.equal(route.ownerNodeId, 'sfu2');
      assert.equal(route.whipUrl, 'http://10.0.0.2:3001/api/channels/arn%3Apeer/whip');
      assert.equal(route.iceTcpAddress, '10.0.0.2:40011');
      assert.match(route.etag, /^sfu2:\d+$/);
    });

    it('returns null when peer has no browserUrl tag', async () => {
      // sfu3 is not in the membership table at all → no tags → null.
      cluster.router._injectForeignClaim('channels:arn:ghost', 'sfu3');
      const route = cr.resolveRoute('arn:ghost');
      assert.equal(route, null);
    });

    it('returns null when no owner exists', () => {
      const route = cr.resolveRoute('arn:never-claimed');
      assert.equal(route, null);
    });

    it('etag changes when ownership transfers', async () => {
      await cr.claim('arn:transfer');
      const before = cr.resolveRoute('arn:transfer');
      // Simulate gossip-observed transfer to sfu2.
      cluster.router._setOwner('channels:arn:transfer', 'sfu2');
      const after = cr.resolveRoute('arn:transfer');
      assert.ok(after);
      assert.notEqual(before.etag, after.etag);
      assert.equal(after.ownerNodeId, 'sfu2');
    });
  });

  describe('release() + re-claim', () => {
    it('releasing a channel lets us re-claim it', async () => {
      await cr.claim('arn:round-trip');
      await cr.release('arn:round-trip');
      // Lease store should be empty for that key.
      assert.equal(leaseStore._store.has('arn:round-trip'), false);
      // The entity-registry should also be empty (router.release fired).
      const owner = await cr.getOwnerNodeId('arn:round-trip');
      assert.equal(owner, null);
      // Re-claim must succeed.
      const result = await cr.claim('arn:round-trip');
      assert.equal(result.owned, true);
      assert.equal(result.ownerNodeId, 'sfu1');
    });

    it('release on un-owned channel is a no-op', async () => {
      await cr.release('arn:nothing');
      // No throw.
    });
  });

  describe('releaseAll()', () => {
    it('releases every locally-claimed channel', async () => {
      await cr.claim('arn:a');
      await cr.claim('arn:b');
      await cr.claim('arn:c');
      await cr.releaseAll();
      assert.equal(await cr.getOwnerNodeId('arn:a'), null);
      assert.equal(await cr.getOwnerNodeId('arn:b'), null);
      assert.equal(await cr.getOwnerNodeId('arn:c'), null);
    });
  });

  describe('getTopology()', () => {
    it('lists every member with browserUrl + ownedChannels counts', async () => {
      await cr.claim('arn:local-a');
      await cr.claim('arn:local-b');
      cluster.router._injectForeignClaim('channels:arn:peer-1', 'sfu2');
      const topo = cr.getTopology();
      assert.ok(Array.isArray(topo.nodes));
      assert.equal(topo.nodes.length, 2);
      const sfu1 = topo.nodes.find((n) => n.nodeId === 'sfu1');
      const sfu2 = topo.nodes.find((n) => n.nodeId === 'sfu2');
      assert.equal(sfu1.browserUrl, 'http://localhost:3931');
      assert.equal(sfu1.iceTcpAddress, 'localhost:40031');
      assert.equal(sfu1.ownedChannels, 2);
      assert.equal(sfu1.status, 'ALIVE');
      assert.equal(sfu2.browserUrl, 'http://10.0.0.2:3001');
      assert.equal(sfu2.iceTcpAddress, '10.0.0.2:40011');
      assert.equal(sfu2.ownedChannels, 1);
      assert.ok(topo.etag.startsWith('"topo-'));
    });

    it('etag is stable when topology is unchanged', async () => {
      await cr.claim('arn:stable');
      const a = cr.getTopology().etag;
      const b = cr.getTopology().etag;
      assert.equal(a, b);
    });

    it('etag changes when ownedChannels count changes', async () => {
      const before = cr.getTopology().etag;
      await cr.claim('arn:churn');
      const after = cr.getTopology().etag;
      assert.notEqual(before, after);
    });
  });

  describe('ownership events', () => {
    it('emits ownership.changed when a peer claims (resource:claimed event)', () => {
      let observed = null;
      cr.on('ownership.changed', (arn, payload) => { observed = { arn, payload }; });
      // Synthesize the registry event ChannelRouter listens for.
      cluster.router.emit('resource:claimed', {
        resourceId: 'channels:arn:remote',
        ownerNodeId: 'sfu2',
        version: 1,
        claimedAt: Date.now(),
        metadata: {},
      });
      assert.ok(observed);
      assert.equal(observed.arn, 'arn:remote');
      assert.equal(observed.payload.newOwnerNodeId, 'sfu2');
    });

    it('emits ownership.changed on resource:transferred', async () => {
      await cr.claim('arn:trans');
      let observed = null;
      cr.on('ownership.changed', (arn, payload) => { observed = { arn, payload }; });
      cluster.router._setOwner('channels:arn:trans', 'sfu2');
      assert.ok(observed);
      assert.equal(observed.arn, 'arn:trans');
      assert.equal(observed.payload.newOwnerNodeId, 'sfu2');
      assert.equal(observed.payload.prevOwnerNodeId, 'sfu1');
    });

    it('emits ownership.lost when the lease times out', async () => {
      await cr.claim('arn:dying');
      let lost = null;
      cr.on('ownership.lost', (arn) => { lost = arn; });
      // Trigger the LeasedKVLock onLeaseLost callback directly via the
      // internal entry — the lock fires it after a renewal failure.
      cr._handleLeaseLost('arn:dying');
      assert.equal(lost, 'arn:dying');
      // Entity-registry release should be fired (asynchronously) — wait a tick.
      await new Promise((r) => setImmediate(r));
      const owner = await cr.getOwnerNodeId('arn:dying');
      assert.equal(owner, null);
    });
  });
});
