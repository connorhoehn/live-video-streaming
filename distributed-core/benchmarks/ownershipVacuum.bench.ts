/**
 * benchmarks/ownershipVacuum.bench.ts
 *
 * Measures the ownership-vacuum window: time between a graceful node.stop()
 * starting and the surviving cluster's RebalanceManager firing
 * `ownership:gained` for the leaving node's resources.
 *
 * Background — websocket-gateway integration v0.3.2:
 *   Pre-fix (v0.3.0): vacuum window was 5–6 seconds (waited for failure-
 *     detector to mark leaving node DEAD).
 *   Post-fix (v0.3.2): "headline" was ~50 ms (one gossip interval).
 *   Empirical band reported by the consumer: 36–496 ms over 5 runs.
 *
 * This benchmark establishes a regression budget. The 1000 ms threshold is
 * intentionally generous — anything past this is a clear regression.
 *
 * Run:
 *   npx ts-node benchmarks/ownershipVacuum.bench.ts
 */

import {
  createCluster,
  ResourceRouter,
  HashPlacement,
  EntityRegistrySyncAdapter,
  RebalanceManager,
  EntityRegistryFactory,
  EntityRegistry,
  AutoReclaimPolicy,
  OwnershipChangePayload,
} from '../src';

interface RunResult {
  vacuumMs: number;
  reclaimedCount: number;
}

async function singleRun(): Promise<RunResult> {
  const cluster = await createCluster({
    size: 3,
    transport: 'in-memory',
    autoStart: false,
    startupDelay: 50,
    nodes: [{ id: 'node-A' }, { id: 'node-B' }, { id: 'node-C' }],
  });

  const handles = cluster.getNodes();
  for (let i = 0; i < handles.length; i++) {
    await handles[i].start();
    if (i < handles.length - 1) await new Promise(r => setTimeout(r, 50));
  }

  // Wait for membership convergence.
  const cd = Date.now() + 5000;
  while (Date.now() < cd) {
    if (handles.every(h => h.getMemberCount() >= 3)) break;
    await new Promise(r => setTimeout(r, 25));
  }

  // Wire each node.
  type Wiring = {
    nodeId: string;
    handle: typeof handles[number];
    registry: EntityRegistry;
    router: ResourceRouter;
    sync: EntityRegistrySyncAdapter;
    autoReclaim: AutoReclaimPolicy;
    manager: RebalanceManager;
    gainedAt: Map<string, number>;
  };
  const wirings: Wiring[] = [];
  for (const h of handles) {
    const nodeId = h.id;
    const registry = EntityRegistryFactory.create({ type: 'crdt', nodeId });
    const router = new ResourceRouter(nodeId, registry, h.getCluster(), {
      placement: new HashPlacement(),
    });
    const sync = new EntityRegistrySyncAdapter(registry, h.getPubSub(), nodeId, {
      topic: 'bench.entity-sync',
    });
    const autoReclaim = new AutoReclaimPolicy(router, {
      strategy: new HashPlacement(),
      jitterMs: 25,
      maxClaimAttempts: 3,
    });
    const manager = new RebalanceManager(router, h.getCluster(), {
      autoRebalanceIntervalMs: 0,
      policies: { autoReclaim },
    });

    await registry.start();
    await router.start();
    await sync.start();
    await autoReclaim.start();
    await manager.start();

    const gainedAt = new Map<string, number>();
    manager.on('ownership:gained', (p: OwnershipChangePayload) => {
      gainedAt.set(p.resourceId, Date.now());
    });
    wirings.push({ nodeId, handle: h, registry, router, sync, autoReclaim, manager, gainedAt });
  }

  await new Promise(r => setTimeout(r, 100));

  // Each node claims rooms via HashPlacement.
  const ROOM_IDS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
  const byId = new Map(wirings.map(w => [w.nodeId, w]));
  for (const id of ROOM_IDS) {
    const owner = wirings[0].router.selectNode(id);
    await byId.get(owner)!.router.claim(id, { metadata: { resourceType: 'room' } });
  }
  await new Promise(r => setTimeout(r, 150));

  // Snapshot reclaim baseline so we measure only post-stop events.
  const survivors = wirings.filter(w => w.nodeId !== 'node-B');
  const baselineGained = new Map(survivors.map(w => [w.nodeId, new Map(w.gainedAt)]));

  const nodeB = byId.get('node-B')!;
  const nodeBOwned = nodeB.router.getOwnedResources().map(r => r.resourceId);

  // Tear down node-B's wiring first so it doesn't react to its own departure.
  await nodeB.manager.stop().catch(() => undefined);
  await nodeB.autoReclaim.stop().catch(() => undefined);
  await nodeB.sync.stop().catch(() => undefined);
  await nodeB.router.stop().catch(() => undefined);
  await nodeB.registry.stop().catch(() => undefined);

  const t0 = Date.now();
  void nodeB.handle.stop().catch(() => undefined);

  // Wait for reclaim to complete.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    let newCount = 0;
    for (const w of survivors) {
      const baseline = baselineGained.get(w.nodeId)!;
      for (const id of nodeBOwned) {
        if (w.gainedAt.has(id) && !baseline.has(id)) newCount++;
      }
    }
    if (newCount >= nodeBOwned.length) break;
    await new Promise(r => setTimeout(r, 5));
  }

  // Compute the latest "ownership:gained" timestamp across survivors for
  // the reclaimed resources. The vacuum is from t0 to that latest event.
  let latestGained = t0;
  let reclaimedCount = 0;
  for (const w of survivors) {
    const baseline = baselineGained.get(w.nodeId)!;
    for (const id of nodeBOwned) {
      const ts = w.gainedAt.get(id);
      if (ts && !baseline.has(id)) {
        reclaimedCount++;
        if (ts > latestGained) latestGained = ts;
      }
    }
  }

  // Cleanup.
  for (const w of survivors) {
    await w.manager.stop().catch(() => undefined);
    await w.autoReclaim.stop().catch(() => undefined);
    await w.sync.stop().catch(() => undefined);
    await w.router.stop().catch(() => undefined);
    await w.registry.stop().catch(() => undefined);
  }
  await Promise.all(survivors.map(w => w.handle.stop().catch(() => undefined)));

  return { vacuumMs: latestGained - t0, reclaimedCount };
}

async function main(): Promise<void> {
  const RUNS = 10;
  const VACUUM_BUDGET_MS = 1000;

  process.stdout.write(`Running ${RUNS} ownership-vacuum measurements...\n`);
  const results: RunResult[] = [];
  for (let i = 0; i < RUNS; i++) {
    const r = await singleRun();
    results.push(r);
    process.stdout.write(`  run ${i + 1}: vacuum=${r.vacuumMs}ms, reclaimed=${r.reclaimedCount}\n`);
  }

  const vacuums = results.map(r => r.vacuumMs).sort((a, b) => a - b);
  const min = vacuums[0];
  const median = vacuums[Math.floor(RUNS / 2)];
  const max = vacuums[RUNS - 1];

  process.stdout.write('\n=== Ownership-vacuum latency ===\n');
  process.stdout.write(`  min:    ${min}ms\n`);
  process.stdout.write(`  median: ${median}ms\n`);
  process.stdout.write(`  max:    ${max}ms\n`);
  process.stdout.write(`  budget: ${VACUUM_BUDGET_MS}ms\n`);

  const allReclaimed = results.every(r => r.reclaimedCount > 0);
  if (!allReclaimed) {
    process.stderr.write('\nFAIL: at least one run failed to reclaim — AutoReclaim regression?\n');
    process.exit(1);
  }

  if (max > VACUUM_BUDGET_MS) {
    process.stderr.write(`\nFAIL: max vacuum ${max}ms exceeds budget ${VACUUM_BUDGET_MS}ms\n`);
    process.exit(1);
  }

  process.stdout.write('\nPASS: all runs within budget; reclaim path healthy.\n');
}

main().catch(err => {
  process.stderr.write(`Bench failed: ${err?.stack ?? err}\n`);
  process.exit(1);
});
