/**
 * auto-reclaim-graceful-stop.test.ts — path-C fix verification
 *
 * Originally pinned the gap. Now pins the fix shipped in v0.3.2 (option 2):
 *
 *   `ResourceRouter` listens for `member:updated` from `ClusterManager`. When a
 *   peer transitions ALIVE → non-ALIVE, the router fires `_handleNodeLeft` for
 *   that peer (idempotent against the later DEAD/`member-left` event).
 *   `AutoReclaimPolicy` therefore sees `resource:orphaned` events during the
 *   `LEAVING` window — not 5-6 seconds later when the failure detector marks
 *   the node DEAD.
 *
 * Empirical effect:
 *
 *   - On graceful `node.stop()`, the surviving routers see `resource:orphaned`
 *     for every resource the leaving node owned, within one gossip interval
 *     (~one `gossipInterval` ms).
 *   - `AutoReclaimPolicy` runs its placement strategy and either claims (if
 *     it's the chosen survivor) or skips with `strategy-chose-other`.
 *   - Net: the ownership-vacuum window collapses from ~5-6 seconds to ~one
 *     gossip round.
 */

import { createCluster } from '../../src/frontdoor/createCluster';
import { ClusterHandle } from '../../src/frontdoor/ClusterHandle';
import { InMemoryAdapter } from '../../src/transport/adapters/InMemoryAdapter';
import { ResourceRouter } from '../../src/routing/ResourceRouter';
import { HashPlacement } from '../../src/routing/PlacementStrategy';
import { AutoReclaimPolicy } from '../../src/routing/AutoReclaimPolicy';
import { EntityRegistrySyncAdapter } from '../../src/cluster/entity/EntityRegistrySyncAdapter';
import { EntityRegistryFactory } from '../../src/cluster/entity/EntityRegistryFactory';
import type { EntityRegistry } from '../../src/cluster/entity/types';
import type { NodeHandle } from '../../src/frontdoor/NodeHandle';

const SYNC_TOPIC = 'autoreclaim-graceful-stop-test';

interface Wiring {
  nodeId: string;
  handle: NodeHandle;
  registry: EntityRegistry;
  router: ResourceRouter;
  syncAdapter: EntityRegistrySyncAdapter;
  autoReclaim: AutoReclaimPolicy;
  reclaimAttempts: string[];
  reclaimSucceeded: string[];
  reclaimSkipped: Array<[string, string]>;
}

async function wire(handle: NodeHandle): Promise<Wiring> {
  const nodeId = handle.id;
  const cluster = handle.getCluster();
  const pubsub = handle.getPubSub();

  const registry = EntityRegistryFactory.create({ type: 'crdt', nodeId });
  const router = new ResourceRouter(nodeId, registry, cluster, {
    placement: new HashPlacement(),
  });
  const syncAdapter = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, {
    topic: SYNC_TOPIC,
  });
  const autoReclaim = new AutoReclaimPolicy(router, {
    strategy: new HashPlacement(),
    jitterMs: 10,
    maxClaimAttempts: 3,
  });

  const reclaimAttempts: string[] = [];
  const reclaimSucceeded: string[] = [];
  const reclaimSkipped: Array<[string, string]> = [];
  autoReclaim.on('reclaim:attempted', (id: string) => reclaimAttempts.push(id));
  autoReclaim.on('reclaim:succeeded', (id: string) => reclaimSucceeded.push(id));
  autoReclaim.on('reclaim:skipped', (id: string, reason: string) =>
    reclaimSkipped.push([id, reason]),
  );

  await registry.start();
  await router.start();
  await syncAdapter.start();
  await autoReclaim.start();

  return {
    nodeId,
    handle,
    registry,
    router,
    syncAdapter,
    autoReclaim,
    reclaimAttempts,
    reclaimSucceeded,
    reclaimSkipped,
  };
}

async function teardown(w: Wiring): Promise<void> {
  try { await w.autoReclaim.stop(); } catch { /* noop */ }
  try { await w.syncAdapter.stop(); } catch { /* noop */ }
  try { await w.router.stop(); } catch { /* noop */ }
  try { await w.registry.stop(); } catch { /* noop */ }
}

describe('AutoReclaimPolicy + graceful node.stop() (path-C fix verification)', () => {
  let cluster: ClusterHandle | null = null;
  let wirings: Wiring[] = [];

  afterEach(async () => {
    for (const w of wirings) {
      await teardown(w).catch(() => undefined);
    }
    if (cluster) {
      for (const node of cluster.getNodes()) {
        if (node.isRunning()) {
          try { await node.stop(); } catch { /* best-effort */ }
        }
      }
      cluster = null;
    }
    wirings = [];
    InMemoryAdapter.clearRegistry();
  }, 30000);

  it('triggers AutoReclaim during the LEAVING window (orphan window collapses to one gossip round)', async () => {
    cluster = await createCluster({
      size: 3,
      transport: 'in-memory',
      autoStart: true,
      startupDelay: 50,
      nodes: [{ id: 'node-A' }, { id: 'node-B' }, { id: 'node-C' }],
    });

    expect(await cluster.waitForConvergence(5000)).toBe(true);

    const handles = cluster.getNodes();
    for (const h of handles) {
      wirings.push(await wire(h));
    }

    const byId = new Map(wirings.map(w => [w.nodeId, w]));
    await new Promise(r => setTimeout(r, 100));

    // Each node claims one room placed by HashPlacement.
    // Use enough rooms (12) that with 3 nodes each one is statistically
    // likely to own at least one. The hash function (SHA-256 since v0.3.4)
    // distributes uniformly enough that 12/3 = 4 expected per node makes
    // a "no-rooms-on-this-node" outcome vanishingly unlikely. We then pick
    // whichever node has the most rooms as the leaver, rather than
    // hard-coding "node-B" — that assumption depended on the MD5 hash
    // distribution and broke when C2 switched to SHA-256.
    const ROOM_IDS = Array.from({ length: 12 }, (_, i) => `r-${i + 1}`);
    const referenceRouter = wirings[0].router;
    for (const roomId of ROOM_IDS) {
      const owner = referenceRouter.selectNode(roomId);
      await byId.get(owner)!.router.claim(roomId, {
        metadata: { resourceType: 'room' },
      });
    }
    await new Promise(r => setTimeout(r, 200));

    // Pick the node with the most rooms as the leaver.
    const leaverWiring = wirings.reduce((best, w) =>
      w.router.getOwnedResources().length > best.router.getOwnedResources().length ? w : best,
    );
    const leaverId = leaverWiring.nodeId;
    const ownedByLeaver = leaverWiring.router.getOwnedResources().map(r => r.resourceId);
    expect(ownedByLeaver.length).toBeGreaterThan(0);

    // Snapshot reclaim counters on the survivors.
    const survivors = wirings.filter(w => w.nodeId !== leaverId);
    const attemptsBefore = survivors.map(w => w.reclaimAttempts.length);

    // Tear down the leaver's policies first so they don't react to its own
    // departure. Don't await handle.stop() — graceful drain blocks for
    // maxShutdownWait (5s); the LEAVING gossip is broadcast inside the first
    // ~50ms, well before stop() returns. Asserting against survivors during
    // that window is the whole point of the test.
    await teardown(leaverWiring);
    void leaverWiring.handle.stop().catch(() => undefined);

    // Wait for AutoReclaim to attempt reclaim on at least one survivor.
    // Budget: 2s (well under the failure-detector timeout). If the fix
    // works, attempts fire within one gossip interval (~50ms default).
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const total = survivors.reduce(
        (sum, w, i) => sum + (w.reclaimAttempts.length - attemptsBefore[i]),
        0,
      );
      if (total > 0) break;
      await new Promise(r => setTimeout(r, 25));
    }

    // ASSERTION: reclaim:attempted fired during the LEAVING window. With the
    // gap unfixed, this would be exactly 0. With the fix in place, every
    // leaver-owned room produces one reclaim:attempted on whichever survivor
    // HashPlacement picks.
    const attemptsTotal = survivors.reduce(
      (sum, w, i) => sum + (w.reclaimAttempts.length - attemptsBefore[i]),
      0,
    );
    expect(attemptsTotal).toBeGreaterThan(0);
    expect(attemptsTotal).toBe(ownedByLeaver.length);

    // Cross-check: survivor registries reflect the new owners — no entity
    // is still recorded as owned by the leaver.
    const checkRegistry = survivors[0].registry;
    const stillOwnedByLeaver = ownedByLeaver.filter(roomId => {
      const ownerOnSurvivor = checkRegistry.getEntity(roomId)?.ownerNodeId;
      return ownerOnSurvivor === leaverId;
    });
    expect(stillOwnedByLeaver.length).toBe(0);
  }, 30000);
});
