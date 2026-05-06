/**
 * Unit tests for ChannelOwnershipRouter — the ResourceRouter-backed
 * replacement for Redis ChannelOwnership (Phase 2, hub#2159).
 */

const assert = require('assert');
const ChannelOwnershipRouter = require('../src/cluster/channel-ownership-router');

// Minimal ResourceRouter mock
function mockRouter(ownedResources = []) {
  const claimed = new Map();
  for (const r of ownedResources) {
    claimed.set(r.resourceId, r);
  }
  let version = ownedResources.length;

  return {
    isLocal(resourceId) {
      return claimed.has(resourceId);
    },
    getOwnedResources() {
      return Array.from(claimed.values());
    },
    getAllResources() {
      return Array.from(claimed.values());
    },
    async claim(resourceId, opts) {
      if (claimed.has(resourceId)) {
        throw new Error(`Resource ${resourceId} already owned`);
      }
      version++;
      const handle = {
        resourceId,
        ownerNodeId: 'node-1',
        metadata: opts?.metadata || {},
        claimedAt: Date.now(),
        version,
      };
      claimed.set(resourceId, handle);
      return handle;
    },
    async release(resourceId) {
      claimed.delete(resourceId);
    },
    async route(resourceId) {
      const handle = claimed.get(resourceId);
      if (!handle) return null;
      return {
        nodeId: handle.ownerNodeId,
        address: 'localhost',
        port: 3001,
        isLocal: true,
      };
    },
  };
}

async function run() {
  console.log('ChannelOwnershipRouter tests');

  // ── Construction ──────────────────────────────────────────────────────────
  console.log('  throws without router');
  assert.throws(() => new ChannelOwnershipRouter({ nodeId: 'n1' }));

  console.log('  throws without nodeId');
  assert.throws(() => new ChannelOwnershipRouter({ router: mockRouter() }));

  // ── claim ─────────────────────────────────────────────────────────────────
  console.log('  claim() returns { ok: true, epoch } on success');
  const router = mockRouter();
  const cor = new ChannelOwnershipRouter({ router, nodeId: 'node-1' });
  const result = await cor.claim('arn:test:channel1');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(typeof result.epoch, 'number');
  assert(result.epoch > 0);

  console.log('  claim() idempotent for already-owned-locally');
  const result2 = await cor.claim('arn:test:channel1');
  assert.strictEqual(result2.ok, true);
  assert.strictEqual(typeof result2.epoch, 'number');

  console.log('  claim() returns { ok: false } on conflict');
  // Simulate remote ownership by pre-claiming in the mock
  const router2 = mockRouter([{
    resourceId: 'channels:arn:test:remote',
    ownerNodeId: 'other-node',
    metadata: {},
    claimedAt: Date.now(),
    version: 5,
  }]);
  const cor2 = new ChannelOwnershipRouter({ router: router2, nodeId: 'node-1' });
  // isLocal returns true for the mock (it's in the map), so let's test a fresh claim conflict
  const router3 = mockRouter();
  const cor3 = new ChannelOwnershipRouter({ router: router3, nodeId: 'node-1' });
  await cor3.claim('arn:conflict');
  // Manually patch the router to throw on next claim
  router3.claim = async () => { throw new Error('already owned by another node'); };
  router3.isLocal = (id) => id === 'channels:arn:conflict';
  const conflictResult = await cor3.claim('arn:new-conflict');
  assert.strictEqual(conflictResult.ok, false);

  // ── release ───────────────────────────────────────────────────────────────
  console.log('  release() succeeds for owned channel');
  const router4 = mockRouter();
  const cor4 = new ChannelOwnershipRouter({ router: router4, nodeId: 'node-1' });
  await cor4.claim('arn:to-release');
  const released = await cor4.release('arn:to-release');
  assert.strictEqual(released, true);

  console.log('  release() no-op for unowned channel');
  const released2 = await cor4.release('arn:never-claimed');
  assert.strictEqual(released2, true);

  // ── resolve ───────────────────────────────────────────────────────────────
  console.log('  resolve() returns owner info for claimed channel');
  const router5 = mockRouter();
  const cor5 = new ChannelOwnershipRouter({ router: router5, nodeId: 'node-1' });
  await cor5.claim('arn:resolvable');
  const owner = await cor5.resolve('arn:resolvable');
  assert.strictEqual(owner.nodeId, 'node-1');

  console.log('  resolve() returns null for unclaimed channel');
  const noOwner = await cor5.resolve('arn:nonexistent');
  assert.strictEqual(noOwner, null);

  // ── list ──────────────────────────────────────────────────────────────────
  console.log('  list() returns owned ARNs');
  const router6 = mockRouter();
  const cor6 = new ChannelOwnershipRouter({ router: router6, nodeId: 'node-1' });
  await cor6.claim('arn:a');
  await cor6.claim('arn:b');
  const list = cor6.list();
  assert.strictEqual(list.length, 2);
  assert(list.includes('arn:a'));
  assert(list.includes('arn:b'));

  console.log('  list() filters out non-channel resources');
  // Manually add a non-channel resource to the mock
  await router6.claim('rooms:some-room', {});
  const list2 = cor6.list();
  assert.strictEqual(list2.length, 2); // still only channel resources

  // ── refresh ───────────────────────────────────────────────────────────────
  console.log('  refresh() returns true for local, false for unowned');
  const refreshed = await cor6.refresh('arn:a');
  assert.strictEqual(refreshed, true);
  const refreshed2 = await cor6.refresh('arn:nonexistent');
  assert.strictEqual(refreshed2, false);

  // ── currentEpoch / validateEpoch ──────────────────────────────────────────
  console.log('  currentEpoch() returns version for claimed resource');
  const epoch = await cor6.currentEpoch('arn:a');
  assert.strictEqual(typeof epoch, 'number');
  assert(epoch > 0);

  console.log('  validateEpoch() returns true for current, false for stale');
  const valid = await cor6.validateEpoch('arn:a', epoch);
  assert.strictEqual(valid, true);
  const stale = await cor6.validateEpoch('arn:a', 0);
  assert.strictEqual(stale, false);

  // ── stopAll ───────────────────────────────────────────────────────────────
  console.log('  stopAll() is a no-op (does not throw)');
  cor6.stopAll();

  console.log('\n✓ All ChannelOwnershipRouter tests passed');
}

run().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
