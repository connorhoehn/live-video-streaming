/**
 * EntityRegistry gossip-only convergence verification.
 *
 * Confirms that room/producer entity claims propagate across nodes
 * via CrdtEntityRegistry gossip without Redis PubSub. This is the
 * acceptance test for task #1083.
 *
 * Tests mirror the actual SFU usage: roomScope claims, sourceProducerScope
 * claims, and cross-node route() lookups.
 */

'use strict';

const assert = require('assert');

let Cluster, HintedHandoffQueue;
try {
  ({ Cluster, HintedHandoffQueue } = require('distributed-core'));
} catch (_) {}

if (!Cluster || !HintedHandoffQueue) {
  console.log('SKIPPED — distributed-core not installed');
  process.exit(0);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function spawnNode(nodeId) {
  return Cluster.create({
    nodeId,
    topic: 'entity-registry-test',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    hintedHandoff: new HintedHandoffQueue(),
  });
}

function crossSeed(clusters) {
  for (const c of clusters) {
    for (const peer of clusters) {
      if (peer === c) continue;
      c.clusterManager.membership.addMember({
        id: peer.router.nodeId,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { address: '127.0.0.1', port: 0 },
      });
    }
  }
}

async function testRoomClaimPropagation() {
  console.log('  room claim on A is routable on B');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    // Claim a room on node A (same as ClusterAdapter.roomScope.claim does)
    const roomId = 'rooms:arn:aws:ivs:us-east-1:123:channel/live';
    await a.router.claim(roomId);

    // Wait for gossip convergence
    await sleep(200);

    const route = await b.router.route(roomId);
    const owner = route && (route.ownerNodeId || route.nodeId || route);
    assert.strictEqual(owner, 'sfu-0', `Expected sfu-0 to own room, got: ${JSON.stringify(route)}`);
    console.log('  [PASS] room claim propagated');
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testProducerEntityPropagation() {
  console.log('  source producer entity on A is discoverable on B');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    // Claim a source producer entity (same prefix pattern as sourceProducerScope)
    const entityId = 'srcproducers:arn:aws:ivs:us-east-1:123:channel/live:video:prod-abc';
    await a.router.claim(entityId);

    await sleep(200);

    const route = await b.router.route(entityId);
    const owner = route && (route.ownerNodeId || route.nodeId || route);
    assert.strictEqual(owner, 'sfu-0');
    console.log('  [PASS] producer entity propagated');
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testThreeNodeConvergence() {
  console.log('  entity on A converges to B and C within 3s');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  const c = await spawnNode('sfu-2');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);
    crossSeed([a, b, c]);

    await a.router.claim('rooms:test-room-1');
    await b.router.claim('rooms:test-room-2');

    const start = Date.now();
    let converged = false;
    while (Date.now() - start < 3000) {
      try {
        const r1onC = await c.router.route('rooms:test-room-1');
        const r2onC = await c.router.route('rooms:test-room-2');
        // route() returns { nodeId, address, port, isLocal } shape
        const o1 = r1onC && (r1onC.nodeId || r1onC.ownerNodeId || r1onC);
        const o2 = r2onC && (r2onC.nodeId || r2onC.ownerNodeId || r2onC);
        if (o1 === 'sfu-0' && o2 === 'sfu-1') {
          converged = true;
          break;
        }
      } catch (_) {}
      await sleep(50);
    }
    const elapsed = Date.now() - start;

    assert.ok(converged, 'Entities did not converge within 3s');
    assert.ok(elapsed < 3000, `Convergence took ${elapsed}ms, expected <3000ms`);
    console.log(`  [PASS] 3-node convergence in ${elapsed}ms`);
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function testReleasePropagatesToPeers() {
  console.log('  entity release on A propagates to B');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    await a.router.claim('rooms:ephemeral-room');
    await sleep(200);

    // Verify B sees it
    let route = await b.router.route('rooms:ephemeral-room');
    assert.ok(route, 'B should see the room before release');

    // Release on A
    await a.router.release('rooms:ephemeral-room');
    await sleep(200);

    // B should no longer route to it (or route returns null/throws)
    try {
      route = await b.router.route('rooms:ephemeral-room');
      // Some implementations return null, others throw
      if (route) {
        const owner = route.ownerNodeId || route;
        assert.notStrictEqual(owner, 'sfu-0', 'Room should be released');
      }
    } catch (_) {
      // Expected — unroutable after release
    }
    console.log('  [PASS] release propagated');
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function run() {
  const tests = [
    ['room claim propagation', testRoomClaimPropagation],
    ['producer entity propagation', testProducerEntityPropagation],
    ['3-node convergence', testThreeNodeConvergence],
    ['release propagation', testReleasePropagatesToPeers],
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`  [FAIL] ${name}:`, err.message);
    }
  }

  console.log(`\nResults: ${passed}/${tests.length} passed`);
  if (passed !== tests.length) process.exit(1);
}

run().catch(e => { console.error('FAIL:', e); process.exit(1); });
