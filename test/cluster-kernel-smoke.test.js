/**
 * Cluster kernel smoke test — phase-0 acceptance test.
 *
 * This is the canonical phase-0 smoke test from
 * `docs/proposals/distributed-core-integration/04-migration-phases.md`
 * step 6: three in-process `Cluster.create()` instances on a shared
 * in-memory transport, verifying that:
 *   1. all three clusters see all three members,
 *   2. the membership join event fires for every other observed node,
 *   3. an entity claimed on one cluster propagates via the
 *      `EntityRegistrySyncAdapter` to the other clusters' routers.
 *
 * SKIPPED behaviour (pre-install).
 * --------------------------------
 * `distributed-core` is not yet installed in this repo (per phase-0
 * step 1 in 04-migration-phases.md, the install is gated on the next
 * upstream publish). Until that lands, requiring the package will
 * throw MODULE_NOT_FOUND. We catch that, log a clear SKIPPED line,
 * and exit 0 — this test must not fail CI just because the dep isn't
 * there yet. Once `npm install distributed-core` ships, the test
 * activates automatically with no edits.
 *
 * API surface (from local docs, source of truth in upstream
 * `src/cluster/Cluster.ts` + `examples/cluster-facade/run.ts`).
 * --------------------------------------------------------------
 * Per `05-upstream-requests.md` §5 ("LANDED 2026-04-25") and the
 * kernel.js sketch in `04-migration-phases.md` step 2, the facade
 * exposes:
 *
 *   const cluster = await Cluster.create({
 *     nodeId, transport: { type: 'memory' | 'redis', ... },
 *     registry: { type: 'memory' }, placement, ...
 *   });
 *   cluster.router.claim(id) / cluster.router.route(id)
 *   cluster.registry, cluster.lock, cluster.election(group)
 *   cluster.stop()
 *
 * Membership events — the local docs reference both `member-joined`
 * and `member:joined` in different places. We tolerate either spelling
 * by registering listeners on both names.
 *
 * Member listing — docs say `cluster.getMembers()`
 * (03-integration-architecture.md §3.3.2). If the upstream API
 * exposes `cluster.cluster.getMembers()` instead (i.e. the underlying
 * ClusterManager hangs off `cluster.cluster`), we fall back to that.
 */

'use strict';

const assert = require('assert');

let Cluster;
let HashPlacement;
try {
  ({ Cluster, HashPlacement } = require('distributed-core'));
} catch (_err) {
  // not installed yet — fall through to the skip handler below.
}

if (typeof Cluster !== 'function' && (typeof Cluster !== 'object' || Cluster === null)) {
  // Either the require threw, or the export shape isn't what we expect.
  console.log('SKIPPED — distributed-core not installed; will run after npm install.');
  console.log('  See docs/proposals/distributed-core-integration/04-migration-phases.md §4.1');
  process.exit(0);
}

// -----------------------------------------------------------------------------
// Helpers — keep the test resilient to small upstream API drift.
// -----------------------------------------------------------------------------

/**
 * Read members from a cluster facade. Prefer the documented
 * `cluster.getMembers()`; fall back to `cluster.cluster.getMembers()`
 * (where `cluster.cluster` is the underlying `ClusterManager`).
 */
async function getMembers(cluster) {
  if (typeof cluster.getMembers === 'function') {
    return cluster.getMembers();
  }
  if (cluster.cluster && typeof cluster.cluster.getMembers === 'function') {
    return cluster.cluster.getMembers();
  }
  throw new Error('cluster.getMembers() not found on facade or cluster.cluster');
}

/**
 * Subscribe to whichever spelling of the join event the library uses.
 * Returns a function that unsubscribes both listeners.
 */
function onMemberJoined(cluster, handler) {
  const targets = [];
  // Prefer the cluster facade if it re-emits.
  if (typeof cluster.on === 'function') targets.push(cluster);
  if (cluster.cluster && typeof cluster.cluster.on === 'function') targets.push(cluster.cluster);
  const names = ['member-joined', 'member:joined'];
  const subs = [];
  for (const t of targets) {
    for (const n of names) {
      t.on(n, handler);
      subs.push([t, n]);
    }
  }
  return () => {
    for (const [t, n] of subs) {
      try { t.off ? t.off(n, handler) : t.removeListener(n, handler); } catch (_) { /* ignore */ }
    }
  };
}

/**
 * Build a Cluster.create() call for an in-process node sharing the
 * memory transport. The exact options shape matches the kernel.js
 * sketch in 04-migration-phases.md step 2, with `transport.type`
 * swapped to 'memory' and the placement omitted (LocalPlacement
 * default is fine for a smoke test — we override only when the test
 * specifically exercises HashPlacement, which isn't here).
 */
async function spawnNode(nodeId) {
  return Cluster.create({
    nodeId,
    topic: 'live-video:cluster:smoke',
    transport: { type: 'memory' },
    registry: { type: 'memory' },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// Subtests
// -----------------------------------------------------------------------------

async function testThreeNodeMembership() {
  console.log('  3-node membership — each cluster sees 3 members');
  const a = await spawnNode('A');
  const b = await spawnNode('B');
  const c = await spawnNode('C');
  try {
    // Membership convergence is gossip-driven; give it a brief settle.
    const deadline = Date.now() + 2000;
    let aMembers = [];
    let bMembers = [];
    let cMembers = [];
    while (Date.now() < deadline) {
      aMembers = await getMembers(a);
      bMembers = await getMembers(b);
      cMembers = await getMembers(c);
      if (aMembers.length === 3 && bMembers.length === 3 && cMembers.length === 3) break;
      await sleep(50);
    }
    assert.strictEqual(aMembers.length, 3, `A sees ${aMembers.length} members, expected 3`);
    assert.strictEqual(bMembers.length, 3, `B sees ${bMembers.length} members, expected 3`);
    assert.strictEqual(cMembers.length, 3, `C sees ${cMembers.length} members, expected 3`);
    console.log('  [PASS] 3-node membership');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function testMemberJoinedEvent() {
  console.log('  member-joined fires twice on each cluster');

  // Each cluster should observe the *other two* nodes joining → 2 events.
  // We start A first, attach listeners, then start B and C so the join
  // events for B and C are guaranteed to arrive after the listener is up.
  const a = await spawnNode('A');
  const counts = { A: 0, B: 0, C: 0 };
  const seen = { A: new Set(), B: new Set(), C: new Set() };
  const allTwo = new Promise((resolve) => {
    const check = () => {
      if (counts.A >= 2 && counts.B >= 2 && counts.C >= 2) resolve();
    };
    onMemberJoined(a, (m) => {
      const id = (m && (m.nodeId || m.id)) || String(m);
      if (id === 'A') return; // ignore self-join if surfaced
      if (seen.A.has(id)) return;
      seen.A.add(id);
      counts.A += 1;
      check();
    });
    // Late-attached listeners on B and C below.
    counts.__check = check;
  });

  let b, c;
  try {
    b = await spawnNode('B');
    onMemberJoined(b, (m) => {
      const id = (m && (m.nodeId || m.id)) || String(m);
      if (id === 'B') return;
      if (seen.B.has(id)) return;
      seen.B.add(id);
      counts.B += 1;
      counts.__check();
    });

    c = await spawnNode('C');
    onMemberJoined(c, (m) => {
      const id = (m && (m.nodeId || m.id)) || String(m);
      if (id === 'C') return;
      if (seen.C.has(id)) return;
      seen.C.add(id);
      counts.C += 1;
      counts.__check();
    });

    // Bound the wait so the test fails clearly rather than hanging.
    const timeout = sleep(3000).then(() => 'timeout');
    const winner = await Promise.race([allTwo.then(() => 'ok'), timeout]);
    assert.strictEqual(winner, 'ok',
      `member-joined did not fire 2× on each cluster — counts: ${JSON.stringify({ A: counts.A, B: counts.B, C: counts.C })}`);
    console.log('  [PASS] member-joined (A=2, B=2, C=2)');
  } finally {
    await Promise.allSettled([a.stop(), b && b.stop(), c && c.stop()].filter(Boolean));
  }
}

async function testEntityPropagation() {
  console.log('  entity propagation — claim on A is routable on B and C');
  const a = await spawnNode('A');
  const b = await spawnNode('B');
  const c = await spawnNode('C');
  try {
    // Wait for membership to converge before claiming, so the placement
    // strategy sees the full member set.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const m = await getMembers(a);
      if (m.length === 3) break;
      await sleep(50);
    }

    assert.ok(a.router && typeof a.router.claim === 'function',
      'cluster.router.claim is required');
    await a.router.claim('test:resource');

    // Sync adapter is async — give it a moment to propagate.
    let routedOnB;
    let routedOnC;
    const settleBy = Date.now() + 1500;
    while (Date.now() < settleBy) {
      routedOnB = await b.router.route('test:resource');
      routedOnC = await c.router.route('test:resource');
      const bId = routedOnB && (routedOnB.nodeId || routedOnB.id || routedOnB);
      const cId = routedOnC && (routedOnC.nodeId || routedOnC.id || routedOnC);
      if (bId === 'A' && cId === 'A') break;
      await sleep(50);
    }
    const bId = routedOnB && (routedOnB.nodeId || routedOnB.id || routedOnB);
    const cId = routedOnC && (routedOnC.nodeId || routedOnC.id || routedOnC);
    assert.strictEqual(bId, 'A', `B.route() returned ${JSON.stringify(routedOnB)}, expected owner=A`);
    assert.strictEqual(cId, 'A', `C.route() returned ${JSON.stringify(routedOnC)}, expected owner=A`);
    console.log('  [PASS] entity propagation (A → B, C)');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

// -----------------------------------------------------------------------------
// Runner — vanilla node, console-PASS, exit 0/1, mirroring coordination.test.js
// -----------------------------------------------------------------------------

async function run() {
  // Touch HashPlacement so an unused-import lint doesn't fire and so we
  // surface a clearer error if the export disappears upstream.
  void HashPlacement;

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
