/**
 * Cluster kernel smoke test — phase-0 acceptance test.
 *
 * Canonical phase-0 smoke from
 * `docs/proposals/distributed-core-integration/04-migration-phases.md`
 * step 6: three in-process `Cluster.create()` instances on a shared
 * in-memory transport, verifying:
 *   1. all three clusters see all three members,
 *   2. the membership join event fires for every other observed node,
 *   3. an entity claimed on one cluster propagates via the
 *      `EntityRegistrySyncAdapter` to the other clusters' routers.
 *
 * SKIPPED behaviour (pre-install). If `distributed-core` isn't installed
 * yet, log SKIPPED + exit 0.
 *
 * API shape — sourced from the canonical example
 * `examples/cluster-facade/run.ts` in the upstream repo:
 *   - Cluster.create({ nodeId, topic, pubsub, registry, ... }) → cluster
 *     (v0.4.0 renamed `transport` → `pubsub` for the cross-node fabric;
 *      `transport` is now a separate optional field for the gossip transport
 *      and defaults to `in-memory`.)
 *   - cluster.start()
 *   - cluster.clusterManager.membership.addMember(...) — pre-seed peers,
 *     because InMemoryAdapter does not auto-discover. In production
 *     gossip discovers them; in-memory smoke tests must seed manually.
 *   - cluster.clusterManager.membership.getAllMembers()
 *   - cluster.clusterManager.on('member-joined' | 'member:joined', ...)
 *   - cluster.router.claim(id) → { resourceId, ownerNodeId, ... }
 *   - cluster.router.route(id) — owner lookup; getAllResources() also exists
 *   - cluster.stop()
 */

'use strict';

const assert = require('assert');

let Cluster;
try {
  ({ Cluster } = require('distributed-core'));
} catch (_err) {
  // not installed yet — fall through to the skip handler below.
}

if (typeof Cluster !== 'function' && (typeof Cluster !== 'object' || Cluster === null)) {
  console.log('SKIPPED — distributed-core not installed; will run after npm install.');
  console.log('  See docs/proposals/distributed-core-integration/04-migration-phases.md §4.1');
  process.exit(0);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function spawnNode(nodeId) {
  return Cluster.create({
    nodeId,
    topic: 'live-video:cluster:smoke',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
  });
}

/**
 * Seed each cluster's membership view with its peers. The InMemoryAdapter
 * doesn't gossip-discover; production would. Mirrors examples/cluster-facade/run.ts.
 */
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

function memberCount(cluster) {
  return cluster.clusterManager.membership.getAllMembers().length;
}

function ownerOf(handle) {
  // The router returns a handle like { resourceId, ownerNodeId }; route()
  // may return the same shape or a bare id. Be liberal in what we accept.
  if (!handle) return null;
  if (typeof handle === 'string') return handle;
  return handle.ownerNodeId || handle.nodeId || handle.id || null;
}

// ── Subtests ─────────────────────────────────────────────────────────────────

async function testThreeNodeMembership() {
  console.log('  3-node membership — each cluster sees 3 members (self + 2 peers)');
  const a = await spawnNode('A');
  const b = await spawnNode('B');
  const c = await spawnNode('C');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);                                       // start handshake settle
    crossSeed([a, b, c]);                                  // simulate gossip discovery
    // membership.addMember is synchronous; counts should be 3 each immediately.
    assert.strictEqual(memberCount(a), 3, `A sees ${memberCount(a)} members, expected 3`);
    assert.strictEqual(memberCount(b), 3, `B sees ${memberCount(b)} members, expected 3`);
    assert.strictEqual(memberCount(c), 3, `C sees ${memberCount(c)} members, expected 3`);
    console.log('  [PASS] 3-node membership');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function testMemberJoinedEvent() {
  console.log('  member-joined fires for each peer added');
  const a = await spawnNode('A');
  const b = await spawnNode('B');
  const c = await spawnNode('C');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);

    // Attach listeners BEFORE seeding so we observe each addMember.
    const counts = { A: 0, B: 0, C: 0 };
    const seen = { A: new Set(), B: new Set(), C: new Set() };

    function attach(cluster, key) {
      // ClusterManager.emitRenamed fires both 'member-joined' and 'member:joined';
      // listen on either spelling. Listening on both would double-count, so prefer
      // the legacy hyphen name and only fall back to colon if hyphen isn't fired.
      const handler = (m) => {
        const id = (m && (m.id || m.nodeId)) || String(m);
        if (id === key) return;            // ignore self if surfaced
        if (seen[key].has(id)) return;
        seen[key].add(id);
        counts[key] += 1;
      };
      cluster.clusterManager.on('member-joined', handler);
    }
    attach(a, 'A');
    attach(b, 'B');
    attach(c, 'C');

    crossSeed([a, b, c]);  // each addMember triggers a member-joined event

    // The membership table emits synchronously, but allow a small tick for
    // any async reposting by the cluster manager.
    await sleep(50);

    assert.strictEqual(counts.A, 2, `A counted ${counts.A} joins, expected 2 (B, C)`);
    assert.strictEqual(counts.B, 2, `B counted ${counts.B} joins, expected 2 (A, C)`);
    assert.strictEqual(counts.C, 2, `C counted ${counts.C} joins, expected 2 (A, B)`);
    console.log('  [PASS] member-joined (A=2, B=2, C=2)');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function testEntityPropagation() {
  console.log('  entity propagation — claim on A is routable on B and C');
  const a = await spawnNode('A');
  const b = await spawnNode('B');
  const c = await spawnNode('C');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);
    crossSeed([a, b, c]);

    // Claim on A. With LocalPlacement (the default), A wins the placement
    // and becomes owner.
    const handle = await a.router.claim('test:resource');
    assert.strictEqual(ownerOf(handle), 'A',
      `expected A to own the claim; got ${JSON.stringify(handle)}`);

    // Sync adapter is async — wait for propagation across the topic.
    await sleep(150);

    const onB = await b.router.route('test:resource');
    const onC = await c.router.route('test:resource');
    assert.strictEqual(ownerOf(onB), 'A',
      `B.route() returned ${JSON.stringify(onB)}, expected owner=A`);
    assert.strictEqual(ownerOf(onC), 'A',
      `C.route() returned ${JSON.stringify(onC)}, expected owner=A`);
    console.log('  [PASS] entity propagation (A → B, C)');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  const subtests = [
    ['3-node membership', testThreeNodeMembership],
    ['member-joined event', testMemberJoinedEvent],
    ['entity propagation', testEntityPropagation],
  ];

  let passed = 0;
  for (const [name, fn] of subtests) {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      console.error(`  [FAIL] ${name}:`, err && err.stack ? err.stack : err);
    }
  }

  console.log('\n========================================');
  console.log(`Results: ${passed}/${subtests.length} passed`);
  console.log('========================================');

  if (passed !== subtests.length) process.exit(1);
}

run().catch((err) => {
  console.error('FAIL (uncaught):', err);
  process.exit(1);
});
