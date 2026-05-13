/**
 * run.ts — Room-Ownership Demo (DC-4.1 worked example)
 *
 * What this demonstrates
 * ----------------------
 * Room-style exclusive ownership using the primitives `websocket-gateway` will
 * integrate against in Track 4:
 *
 *   - createCluster              — 3 nodes, in-memory transport, single process.
 *   - CrdtEntityRegistry         — recommended for partition-safety (LWW + tombstones).
 *   - ResourceRouter             — HashPlacement so each room has one deterministic owner.
 *   - EntityRegistrySyncAdapter  — cross-node sync over the cluster's PubSub.
 *   - RebalanceManager           — orchestrator. Subscribes directly to the
 *                                  router (resource:claimed / resource:transferred)
 *                                  and emits ownership:gained / ownership:lost.
 *                                  This is the single surface a consumer
 *                                  hydrates / flushes presence on.
 *
 * What this does NOT demonstrate (yet)
 * -------------------------------------
 * The AutoReclaimPolicy + node-failure recovery path. As of v0.3.0 that
 * end-to-end story isn't validated under the in-memory transport — graceful
 * stop doesn't propagate membership changes fast enough for AutoReclaim to
 * pick the right new owner via HashPlacement. Tracked as a follow-up; see
 * docs/ROADMAP.md. For Track 4, you'll want to verify reclaim on your real
 * stack as your first work item.
 *
 * Phases
 * ------
 *   PHASE 1: 3-node in-memory cluster, wait for membership convergence.
 *   PHASE 2: Per-node wire CrdtRegistry + Router + SyncAdapter + Manager.
 *   PHASE 3: Claim 6 rooms via HashPlacement. Print initial ownership map.
 *   PHASE 4: Explicit transfer — node-A hands `room-epsilon` to node-C via
 *            router.transfer(). Watch ownership:lost on A, ownership:gained
 *            on C. This is the pattern websocket-gateway will trigger from
 *            its own room-rebalancing logic.
 *   PHASE 5: Final ownership map + per-node tally.
 *
 * Run:
 *   tsx examples/room-ownership/run.ts
 *
 * Total runtime: ~3s. Exits 0 on success.
 */

import {
  createCluster,
  ClusterHandle,
  NodeHandle,
  ResourceRouter,
  HashPlacement,
  EntityRegistrySyncAdapter,
  RebalanceManager,
  OwnershipChangePayload,
  EntityRegistryFactory,
  EntityRegistry,
} from 'distributed-core';

const T0 = Date.now();
const ts = (): string => `[+${((Date.now() - T0) / 1000).toFixed(2)}s]`;
const log = (msg: string): void => process.stdout.write(`${ts()} ${msg}\n`);
const section = (title: string): void =>
  process.stdout.write(`\n${'='.repeat(64)}\n--- ${title} ---\n${'='.repeat(64)}\n`);
const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

const ROOM_TYPE = 'room';
const SYNC_TOPIC = 'demo.entity-sync';
const ROOM_IDS = [
  'room-alpha',
  'room-beta',
  'room-gamma',
  'room-delta',
  'room-epsilon',
  'room-zeta',
];

interface NodeWiring {
  nodeId: string;
  handle: NodeHandle;
  registry: EntityRegistry;
  router: ResourceRouter;
  syncAdapter: EntityRegistrySyncAdapter;
  manager: RebalanceManager;
  gained: OwnershipChangePayload[];
  lost: OwnershipChangePayload[];
}

async function wireNode(handle: NodeHandle): Promise<NodeWiring> {
  const nodeId = handle.id;
  const cluster = handle.getCluster();
  const pubsub = handle.getPubSub();

  // CrdtEntityRegistry — recommended for partition tolerance. LWW with logical
  // timestamps + lexicographic nodeId tiebreak; tombstones prevent zombie
  // CREATEs after a partition heal. See docs/ARCHITECTURE.md "Partition behaviour".
  const registry = EntityRegistryFactory.create({ type: 'crdt', nodeId });

  // ResourceRouter with HashPlacement — every node sees the same membership
  // and the same hash function, so they all agree on each room's owner.
  const router = new ResourceRouter(nodeId, registry, cluster, {
    placement: new HashPlacement(),
  });

  // EntityRegistrySyncAdapter bridges local registry mutations to PubSub so
  // peer nodes converge on the same ownership picture.
  const syncAdapter = new EntityRegistrySyncAdapter(registry, pubsub, nodeId, {
    topic: SYNC_TOPIC,
  });

  // RebalanceManager — single integration point. Subscribes directly to the
  // router (no separate ResourceRegistry needed) and emits
  // ownership:gained / ownership:lost on real ownership transitions.
  // We don't wire AutoReclaim for this demo — see the file-level docstring.
  const manager = new RebalanceManager(router, cluster, {
    autoRebalanceIntervalMs: 0, // demo is short — no periodic timer
  });

  // Lifecycle order: registry → router → sync → manager.
  await registry.start();
  await router.start();
  await syncAdapter.start();
  await manager.start();

  const gained: OwnershipChangePayload[] = [];
  const lost: OwnershipChangePayload[] = [];
  manager.on('ownership:gained', (payload: OwnershipChangePayload) => {
    gained.push(payload);
    log(
      `  [${nodeId}] ownership:gained ${payload.resourceId} ` +
      `(prev=${payload.previousOwnerId ?? 'none'})`,
    );
  });
  manager.on('ownership:lost', (payload: OwnershipChangePayload) => {
    lost.push(payload);
    log(
      `  [${nodeId}] ownership:lost   ${payload.resourceId} ` +
      `→ ${payload.newOwnerId}`,
    );
  });

  return { nodeId, handle, registry, router, syncAdapter, manager, gained, lost };
}

async function teardownNode(w: NodeWiring): Promise<void> {
  // Reverse start order. Each call wrapped — allow partial-teardown after
  // crashes / errors without aborting the rest.
  try { await w.manager.stop(); } catch { /* noop */ }
  try { await w.syncAdapter.stop(); } catch { /* noop */ }
  try { await w.router.stop(); } catch { /* noop */ }
  try { await w.registry.stop(); } catch { /* noop */ }
}

async function main(): Promise<void> {
  // ---------------------------------------------------------------------
  // PHASE 1: 3-node cluster
  // ---------------------------------------------------------------------
  section('PHASE 1: STARTUP — 3-node in-memory cluster');

  const cluster: ClusterHandle = await createCluster({
    size: 3,
    transport: 'in-memory',
    autoStart: false,
    startupDelay: 50,
    nodes: [{ id: 'node-A' }, { id: 'node-B' }, { id: 'node-C' }],
  });

  const handles = cluster.getNodes();
  for (let i = 0; i < handles.length; i++) {
    await handles[i].start();
    if (i < handles.length - 1) await sleep(50);
  }

  const convergeDeadline = Date.now() + 5000;
  let converged = false;
  while (Date.now() < convergeDeadline) {
    if (handles.every(h => h.getMemberCount() >= 3)) {
      converged = true;
      break;
    }
    await sleep(50);
  }
  log(`Cluster converged: ${converged}`);
  for (const h of handles) {
    log(`  ${h.id} member-count=${h.getMemberCount()}`);
  }

  // ---------------------------------------------------------------------
  // PHASE 2: Wire ownership primitives per node
  // ---------------------------------------------------------------------
  section('PHASE 2: WIRING — CrdtRegistry + ResourceRouter + RebalanceManager');

  const wirings: NodeWiring[] = [];
  for (const h of handles) {
    const w = await wireNode(h);
    wirings.push(w);
    log(`  ${w.nodeId}: registry(crdt) + router + sync + manager started`);
  }

  const byId = new Map(wirings.map(w => [w.nodeId, w]));
  await sleep(100); // let sync subscriptions settle

  // ---------------------------------------------------------------------
  // PHASE 3: Claim 6 rooms via HashPlacement
  // ---------------------------------------------------------------------
  section('PHASE 3: CLAIM 6 ROOMS via HashPlacement');

  const referenceRouter = wirings[0].router;
  const ownerByRoom = new Map<string, string>();
  for (const roomId of ROOM_IDS) {
    ownerByRoom.set(roomId, referenceRouter.selectNode(roomId));
  }

  for (const [roomId, ownerId] of ownerByRoom) {
    const ownerWiring = byId.get(ownerId)!;
    await ownerWiring.router.claim(roomId, {
      metadata: { resourceType: ROOM_TYPE },
    });
  }
  await sleep(150);

  log('Initial ownership map:');
  for (const roomId of ROOM_IDS) {
    log(`  ${roomId.padEnd(14)} → ${ownerByRoom.get(roomId)}`);
  }

  log('Per-node owned counts:');
  for (const w of wirings) {
    log(`  ${w.nodeId}: ${w.router.getOwnedResources().length}`);
  }

  // ---------------------------------------------------------------------
  // PHASE 4: Explicit transfer
  //
  // Pick a room currently owned by node-A and transfer it to node-C via
  // router.transfer(). The router emits resource:transferred, RebalanceManager
  // updates its ownership cache and fires ownership:lost on the source node
  // and ownership:gained on the destination. This is the pattern websocket-
  // gateway will use when its own rebalancing logic moves a room.
  // ---------------------------------------------------------------------
  section('PHASE 4: EXPLICIT TRANSFER — node-A → node-C');

  const nodeA = byId.get('node-A')!;
  const nodeC = byId.get('node-C')!;

  // Pick the first room node-A owns.
  const ownedByA = nodeA.router.getOwnedResources().map(r => r.resourceId);
  const transferRoomId = ownedByA[0];
  log(`Transferring ${transferRoomId} from node-A → node-C`);

  await nodeA.router.transfer(transferRoomId, 'node-C');
  await sleep(200); // wait for sync propagation

  // ---------------------------------------------------------------------
  // PHASE 5: Final ownership map
  // ---------------------------------------------------------------------
  section('PHASE 5: FINAL OWNERSHIP MAP');

  const finalOwner = new Map<string, string>();
  for (const roomId of ROOM_IDS) {
    let owner = 'UNKNOWN';
    for (const w of wirings) {
      if (w.router.isLocal(roomId)) {
        owner = w.nodeId;
        break;
      }
    }
    finalOwner.set(roomId, owner);
  }

  log('Final ownership:');
  for (const roomId of ROOM_IDS) {
    const before = ownerByRoom.get(roomId)!;
    const after = finalOwner.get(roomId)!;
    const tag = before === after ? '(unchanged)' : `(was ${before})`;
    log(`  ${roomId.padEnd(14)} → ${after.padEnd(8)} ${tag}`);
  }

  log('Per-node ownership-event tally:');
  for (const w of wirings) {
    log(`  ${w.nodeId}: gained=${w.gained.length} lost=${w.lost.length}`);
  }

  // Verify the transfer actually moved the room.
  if (finalOwner.get(transferRoomId) !== 'node-C') {
    log(`FAIL: ${transferRoomId} did not migrate to node-C (got ${finalOwner.get(transferRoomId)})`);
    process.exitCode = 1;
  } else if (
    !nodeA.lost.some(p => p.resourceId === transferRoomId) ||
    !nodeC.gained.some(p => p.resourceId === transferRoomId)
  ) {
    log(`FAIL: ownership events did not fire correctly for ${transferRoomId}`);
    process.exitCode = 1;
  } else {
    log(`PASS: ${transferRoomId} migrated A → C; ownership events fired on both sides`);
  }

  // ---------------------------------------------------------------------
  // Teardown
  //
  // CRITICAL ORDERING for production code: stop the NodeHandle FIRST, then
  // tear down the local ownership wiring (manager / router / sync / registry).
  //
  // Why: NodeHandle.stop() triggers the graceful-leave path. Peers see
  //   ALIVE → LEAVING within one gossip interval, and on the LEAVING node
  //   itself, RebalanceManager fires ownership:lost for any resource that
  //   the cluster reassigns. Consumers (e.g. websocket-gateway's room-
  //   ownership-service) hook ownership:lost to flush local presence /
  //   in-flight messages before disconnecting clients.
  //
  //   If you teardown the manager BEFORE node.stop(), the local manager is
  //   unsubscribed when LEAVING fires and never delivers ownership:lost —
  //   silent loss of the flush hook.
  //
  // For THIS demo the order doesn't matter (all 3 nodes stop in parallel
  // and we're not asserting on local ownership:lost), but the comment is
  // load-bearing for anyone copying this pattern.
  // ---------------------------------------------------------------------
  section('TEARDOWN');

  // Stop NodeHandles first. Each runs the cluster's 5s graceful drain in
  // parallel, so total teardown is ~5s rather than ~15s sequential.
  await Promise.all(wirings.map(w => w.handle.stop().catch(() => undefined)));
  // Then tear down the ownership wiring. By now any ownership:lost hooks
  // would have already fired on the local managers if the cluster had
  // moved resources elsewhere.
  await Promise.all(wirings.map(teardownNode));

  log('Demo complete.');
}

main().catch(err => {
  process.stderr.write(`Demo failed: ${err?.stack ?? err}\n`);
  process.exit(1);
});
