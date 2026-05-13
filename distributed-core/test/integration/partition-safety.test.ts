/**
 * partition-safety.test.ts — DC-4.4
 *
 * Audits what happens when a cluster splits, both halves run AutoReclaimPolicy
 * against the same resource, and the partition heals.
 *
 * The library has never claimed split-brain immunity (see
 * `docs/ARCHITECTURE.md` "Partition behavior" — `EntityRegistrySyncAdapter` is
 * "best-effort delivery" with "eventual" consistency). This test documents
 * what "eventual" means here, concretely.
 *
 * VERDICT (empirical, asserted below):
 *   1. During the partition, BOTH halves end up owning the resource locally.
 *      Original owner A keeps `room-1` (no one in {A, B} ever sees it
 *      orphaned). The far side {C, D} sees A "leave", AutoReclaim fires, and
 *      one of C / D wins the local race and ends up owning `room-1` in its
 *      own registry. Result: A.registry says owner=A, C.registry says owner=C
 *      (or D). DOUBLE-OWNERSHIP IS REAL during the partition.
 *
 *   2. After heal, the divergence DOES NOT auto-reconcile. The reason is in
 *      `src/cluster/entity/InMemoryEntityRegistry.ts:158-170` —
 *      `applyRemoteUpdate` for `'CREATE'` is guarded by
 *      `if (!this.entities.has(entityId))` and is a no-op when the entity
 *      already exists locally. Each side's CREATE was published with
 *      `version: 1` (the value `proposeEntity` always assigns) so even a
 *      version-vector compare would tie. The first writer locally wins
 *      *forever* on that node, regardless of wall-clock or version order
 *      across nodes. This is "first-write-locally-wins-permanently", NOT
 *      last-write-wins.
 *
 *   3. There is exactly one in-tree knob that *could* break the tie, and it
 *      is not engaged by AutoReclaimPolicy on its own:
 *      `EntityRegistrySyncAdapter.start()` does not run a delta-sync /
 *      anti-entropy pass on heal. CRDT-backed registries
 *      (`CrdtEntityRegistry`) would converge on heal because their
 *      `applyRemoteUpdate` is conflict-free; this verdict is specifically
 *      for the InMemory and WAL registries that AutoReclaimPolicy is
 *      typically wired against in the published examples.
 *
 * If the assertions in this test ever drift, update both this test AND the
 * "Partition behaviour" section in `docs/ARCHITECTURE.md`.
 *
 * To rerun:
 *   npx jest --config jest.integration.config.js test/integration/partition-safety.test.ts
 */

import { ClusterSimulator } from './helpers/ClusterSimulator';
import { AutoReclaimPolicy } from '../../src/routing/AutoReclaimPolicy';
import { LocalPlacement, HashPlacement } from '../../src/routing/PlacementStrategy';

jest.setTimeout(15000);

// ---------------------------------------------------------------------------
// Helper: poll an observable predicate until true or timeout. No setTimeout(N)
// "hopefully it converged" — we await observable cluster state.
// ---------------------------------------------------------------------------

async function waitFor(
  pred: () => boolean,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 5;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `waitFor timeout after ${timeoutMs}ms${opts.label ? ` (${opts.label})` : ''}`
  );
}

describe('Partition safety (DC-4.4)', () => {
  let sim: ClusterSimulator;
  const policies: AutoReclaimPolicy[] = [];

  beforeEach(async () => {
    sim = new ClusterSimulator([
      { nodeId: 'node-a', address: '10.0.0.1', port: 7001 },
      { nodeId: 'node-b', address: '10.0.0.2', port: 7002 },
      { nodeId: 'node-c', address: '10.0.0.3', port: 7003 },
      { nodeId: 'node-d', address: '10.0.0.4', port: 7004 },
    ]);
    await sim.startAll();
  });

  afterEach(async () => {
    for (const p of policies.splice(0)) {
      await p.stop();
    }
    await sim.stopAll();
  });

  it('two halves both end up owning the same resource; heal does NOT reconcile', async () => {
    const a = sim.node('node-a');
    const b = sim.node('node-b');
    const c = sim.node('node-c');
    const d = sim.node('node-d');

    // Wire AutoReclaimPolicy on every node.
    //
    // We need exactly one node on the {C, D} side to win the reclaim race
    // deterministically. Using LocalPlacement, both C and D would each pick
    // themselves and we'd have a non-deterministic race. HashPlacement is
    // deterministic given a stable candidate list — find a resourceId that
    // (a) hashes to A in the full cluster (so no one but A claims initially)
    // and (b) hashes to C when the alive set is {C, D} (so on the right half
    // of the partition, C deterministically wins the reclaim).
    const hash = new HashPlacement();
    let resourceId: string | null = null;
    for (let i = 0; i < 500; i++) {
      const rid = `room-${i}`;
      const fullCluster = ['node-a', 'node-b', 'node-c', 'node-d'];
      const rightHalf = ['node-c', 'node-d'];
      if (
        hash.selectNode(rid, 'node-a', fullCluster) === 'node-a' &&
        hash.selectNode(rid, 'node-c', rightHalf) === 'node-c'
      ) {
        resourceId = rid;
        break;
      }
    }
    expect(resourceId).not.toBeNull();
    const RID = resourceId!;

    // Use HashPlacement on every node so the placement decision is global,
    // not local. Each node will independently compute the same answer given
    // the same alive set.
    for (const n of [a, b, c, d]) {
      const policy = new AutoReclaimPolicy(n.router, {
        strategy: hash,
        jitterMs: 0,
        maxClaimAttempts: 1,
      });
      await policy.start();
      policies.push(policy);
    }

    // ------------------------------------------------------------------
    // Step 1: A claims RID, all four nodes converge to "owner = A".
    // ------------------------------------------------------------------
    await a.router.claim(RID);
    await waitFor(
      () =>
        b.registry.getEntityHost(RID) === 'node-a' &&
        c.registry.getEntityHost(RID) === 'node-a' &&
        d.registry.getEntityHost(RID) === 'node-a',
      { label: 'pre-partition convergence' }
    );

    // ------------------------------------------------------------------
    // Step 2: Partition into {A, B} | {C, D}.
    //
    // ClusterSimulator.partition emits `member-left` on each side for the
    // across-partition nodes (helpers/ClusterSimulator.ts:262-279). Each
    // ResourceRouter on the {C, D} side then emits `resource:orphaned` for
    // entities owned by A (or B). On the {A, B} side, A and B see C/D as
    // gone, but neither owns any resource owned by C/D, so no orphan fires
    // there.
    // ------------------------------------------------------------------
    await sim.partition(['node-a', 'node-b'], ['node-c', 'node-d']);

    // ------------------------------------------------------------------
    // Step 3: AutoReclaim on {C, D} runs. C deterministically wins the
    // HashPlacement decision and ends up owning RID locally. A's view is
    // untouched.
    // ------------------------------------------------------------------
    await waitFor(() => c.registry.getEntityHost(RID) === 'node-c', {
      label: 'reclaim on right half',
    });

    // Sanity: A's view never moves — A is still owner on the {A, B} side.
    expect(a.registry.getEntityHost(RID)).toBe('node-a');
    expect(b.registry.getEntityHost(RID)).toBe('node-a');

    // Sanity: the split is real — {A, B} side and {C, D} side disagree.
    expect(c.registry.getEntityHost(RID)).toBe('node-c');
    // d either has node-c (heard the publish from C in the same half) or
    // still has node-a (didn't hear in time). Either way, the {C, D} side
    // does NOT think A still owns it (A is gone from its alive set, and
    // C published its CREATE to the {C, D} side of the bus).
    await waitFor(() => d.registry.getEntityHost(RID) === 'node-c', {
      label: 'right half intra-half propagation',
    });

    // VERDICT 1: DOUBLE-OWNERSHIP DURING PARTITION IS REAL.
    expect(a.registry.getEntityHost(RID)).toBe('node-a');
    expect(c.registry.getEntityHost(RID)).toBe('node-c');

    // ------------------------------------------------------------------
    // Step 4: Heal the partition. The bus now delivers everywhere. But
    // there is no anti-entropy / re-sync on heal — the only deliveries
    // that happen post-heal are NEW publishes. Nothing republishes RID
    // automatically, so the divergent state is sticky.
    // ------------------------------------------------------------------
    await sim.heal();

    // Give any in-flight messages a chance to deliver. This is bounded by
    // the bus, not a hopeful sleep — once the next macrotask runs, any
    // queued microtasks have flushed.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // VERDICT 2: HEAL DOES NOT RECONCILE.
    //
    // A still says A. C still says C. Each side's `applyRemoteUpdate` for
    // `'CREATE'` saw "entity already exists locally" and silently dropped
    // the cross-half message — see InMemoryEntityRegistry.ts:158-170.
    expect(a.registry.getEntityHost(RID)).toBe('node-a');
    expect(b.registry.getEntityHost(RID)).toBe('node-a');
    expect(c.registry.getEntityHost(RID)).toBe('node-c');
    expect(d.registry.getEntityHost(RID)).toBe('node-c');

    // VERDICT 3: BOTH HALVES BELIEVE THEY ARE THE OWNER. router.isLocal is
    // the call AutoReclaimPolicy / consumer code uses to decide whether to
    // serve traffic locally. After heal, both A and C say "yes".
    expect(a.router.isLocal(RID)).toBe(true);
    expect(c.router.isLocal(RID)).toBe(true);

    // The version vectors carry no tiebreak signal: both sides' CREATE was
    // published with version=1 (proposeEntity always uses 1 — see
    // InMemoryEntityRegistry.ts:46). There is no per-resource Lamport clock
    // or vector clock that would let applyRemoteUpdate pick a winner here.
    const aRecord = a.registry.getEntity(RID);
    const cRecord = c.registry.getEntity(RID);
    expect(aRecord?.version).toBe(1);
    expect(cRecord?.version).toBe(1);
  });

  it('reconciliation requires explicit re-publish (DELETE + CREATE) on one side', async () => {
    // Documents the manual remediation path consumers MUST use when they
    // detect divergence (e.g. via a downstream business-level read that
    // sees two owners). The library exposes the primitives; orchestrating
    // the resolution is on the caller.

    const a = sim.node('node-a');
    const b = sim.node('node-b');
    const c = sim.node('node-c');
    const d = sim.node('node-d');

    for (const n of [a, b, c, d]) {
      const policy = new AutoReclaimPolicy(n.router, {
        strategy: new LocalPlacement(),
        jitterMs: 0,
        maxClaimAttempts: 1,
      });
      await policy.start();
      policies.push(policy);
    }

    const RID = 'manual-resolve';
    await a.router.claim(RID);
    await waitFor(
      () =>
        c.registry.getEntityHost(RID) === 'node-a' &&
        d.registry.getEntityHost(RID) === 'node-a',
      { label: 'pre-partition convergence' }
    );

    await sim.partition(['node-a', 'node-b'], ['node-c', 'node-d']);

    // Both C and D will reclaim locally under LocalPlacement. We don't
    // care which "wins" the publish race within the right half — we only
    // need to assert the {A, B} half and {C, D} half disagree.
    await waitFor(
      () =>
        c.registry.getEntityHost(RID) === 'node-c' ||
        c.registry.getEntityHost(RID) === 'node-d',
      { label: 'reclaim ran on right half' }
    );

    await sim.heal();
    await new Promise((r) => setImmediate(r));

    // Still divergent post-heal.
    expect(a.registry.getEntityHost(RID)).toBe('node-a');
    const cBeforeFix = c.registry.getEntityHost(RID);
    expect(cBeforeFix === 'node-c' || cBeforeFix === 'node-d').toBe(true);

    // Manual remediation: A (the side the operator picks as authoritative)
    // releases and re-claims. The release publishes a DELETE that IS
    // honoured everywhere (DELETE has no "already exists" guard in
    // InMemoryEntityRegistry.ts:188-194). Then the fresh CREATE
    // re-establishes a single global owner.
    await a.router.release(RID);
    await waitFor(
      () =>
        c.registry.getEntityHost(RID) === null &&
        d.registry.getEntityHost(RID) === null,
      { label: 'DELETE propagated post-heal' }
    );

    await a.router.claim(RID);
    await waitFor(
      () =>
        b.registry.getEntityHost(RID) === 'node-a' &&
        c.registry.getEntityHost(RID) === 'node-a' &&
        d.registry.getEntityHost(RID) === 'node-a',
      { label: 'post-fix convergence' }
    );

    // All four nodes now agree.
    expect(a.registry.getEntityHost(RID)).toBe('node-a');
    expect(b.registry.getEntityHost(RID)).toBe('node-a');
    expect(c.registry.getEntityHost(RID)).toBe('node-a');
    expect(d.registry.getEntityHost(RID)).toBe('node-a');
  });
});
