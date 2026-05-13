/**
 * graceful-leave.test.ts -- DC-1.2
 *
 * Audits the empirical behaviour of a clean shutdown via `node.stop()`.
 *
 * The question we are answering: when a node calls `node.stop()`, what does
 * a peer's membership view show, and how quickly?
 *
 * Empirical answer (verified by the assertions below):
 *
 *   1. `node.stop()` triggers `ClusterManager.leave()`, which marks the local
 *      node as `LEAVING` (status), bumps its version, immediately gossips the
 *      update, waits `lifecycleConfig.maxShutdownWait` ms, then tears down.
 *
 *   2. The peer therefore observes `member:updated` with status=LEAVING within
 *      one gossip round (typically <100ms with in-memory transport).
 *
 *   3. After the leaving node's transport shuts down, heartbeats stop arriving.
 *      The failure detector on the peer marks the node DEAD after ~deadTimeout
 *      (default 6s), which fires `member:left`.
 *
 *   4. The leaving node is NOT removed from the peer's membership map; its
 *      entry remains for `pruneDeadNodes(maxAge)` to clean up later.
 *
 *   5. The v0.3.2 fix ensures ResourceRouter handles LEAVING->DEAD transitions
 *      immediately via `member:updated`, so resource reclaim happens during the
 *      LEAVING window rather than waiting for the failure detector.
 *
 * Event sequence on the surviving node:
 *   t=0          node.stop() called on the leaving node
 *   t~gossip     member:updated fires (status=LEAVING)
 *   t~deadTO     member:left fires (failure detector marks DEAD)
 *
 * If the assertions in this test ever drift, update both this test AND the
 * "Graceful leave semantics" section in `docs/INTEGRATION.md`.
 */

import { createCluster } from '../../src/frontdoor/createCluster';
import { ClusterHandle } from '../../src/frontdoor/ClusterHandle';
import { InMemoryAdapter } from '../../src/transport/adapters/InMemoryAdapter';
import { NodeInfo } from '../../src/cluster/types';

describe('Graceful leave (DC-1.2)', () => {
  let cluster: ClusterHandle | null = null;

  afterEach(async () => {
    if (cluster) {
      // Stop any nodes that are still running (the test may have stopped some).
      for (const node of cluster.getNodes()) {
        if (node.isRunning()) {
          try {
            await node.stop();
          } catch {
            /* best-effort cleanup */
          }
        }
      }
      cluster = null;
    }
    InMemoryAdapter.clearRegistry();
  }, 30000);

  it('peer observes member:updated (LEAVING) then member:left during graceful stop', async () => {
    cluster = await createCluster({
      size: 2,
      transport: 'in-memory',
      autoStart: true,
      startupDelay: 50,
      nodes: [{ id: 'node-A' }, { id: 'node-B' }],
    });

    const converged = await cluster.waitForConvergence(10000);
    expect(converged).toBe(true);

    const nodeA = cluster.getNode(0);
    const nodeB = cluster.getNode(1);
    const idB = nodeB.id;

    // Sanity: peer A sees B as ALIVE before the leave.
    const before = nodeA.getMembership().get(idB);
    expect(before).toBeDefined();
    expect(before!.status).toBe('ALIVE');

    // ---------------------------------------------------------------
    // Record events on Node A's ClusterManager
    // ---------------------------------------------------------------
    const memberUpdatedEvents: Array<{ nodeInfo: NodeInfo; timestamp: number }> = [];
    const memberLeftEvents: Array<{ nodeId: string; timestamp: number }> = [];
    const testStart = Date.now();

    nodeA.getCluster().on('member:updated', (nodeInfo: NodeInfo) => {
      if (nodeInfo.id === idB) {
        memberUpdatedEvents.push({ nodeInfo, timestamp: Date.now() - testStart });
      }
    });
    nodeA.getCluster().on('member:left', (nodeId: string) => {
      if (nodeId === idB) {
        memberLeftEvents.push({ nodeId, timestamp: Date.now() - testStart });
      }
    });

    // ---------------------------------------------------------------
    // Trigger graceful leave
    // ---------------------------------------------------------------
    // node.stop() -> cluster.leave(5000) -> marks LEAVING, gossips,
    // waits maxShutdownWait, then transport.stop().
    const stopStart = Date.now();
    await nodeB.stop();
    const stopElapsed = Date.now() - stopStart;

    // ---------------------------------------------------------------
    // Assert: member:updated fired with status=LEAVING
    // ---------------------------------------------------------------
    // The immediate gossip in lifecycle.leave() reaches A within one gossip
    // interval. With in-memory transport this is nearly instant.
    const leavingEvents = memberUpdatedEvents.filter(
      e => e.nodeInfo.status === 'LEAVING',
    );
    expect(leavingEvents.length).toBeGreaterThanOrEqual(1);

    // The LEAVING update should arrive well under 2 seconds (generous ceiling).
    expect(leavingEvents[0].timestamp).toBeLessThan(2000);

    // ---------------------------------------------------------------
    // Assert: the leaving node is no longer ALIVE in the peer's view
    // ---------------------------------------------------------------
    const aliveIds = nodeA.getCluster().getAliveMembers().map(m => m.id);
    expect(aliveIds).not.toContain(idB);

    // ---------------------------------------------------------------
    // Assert: the entry remains in the membership map (not pruned)
    // ---------------------------------------------------------------
    const entry = nodeA.getMembership().get(idB);
    expect(entry).toBeDefined();
    expect(entry!.status).not.toBe('ALIVE');

    // ---------------------------------------------------------------
    // Assert: node.stop() is bounded
    // ---------------------------------------------------------------
    // leave gossip happens inside the maxShutdownWait window. The 8s
    // ceiling is generous; in practice this completes in ~5s.
    expect(stopElapsed).toBeLessThan(8000);

    // ---------------------------------------------------------------
    // Wait for failure detector to fire member:left
    // ---------------------------------------------------------------
    // The failure detector's deadTimeout is 6s by default. After
    // transport teardown, heartbeats stop, so the FD marks the node
    // DEAD after deadTimeout. We poll for up to 10s.
    const deadline = Date.now() + 10000;
    while (memberLeftEvents.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }

    // member:left fires once the failure detector marks the node DEAD.
    // This may not fire in all configurations (e.g. if the FD was stopped
    // during leave). We assert it fires when the node was alive long enough
    // for the FD to have been monitoring it.
    expect(memberLeftEvents.length).toBeGreaterThanOrEqual(1);

    // The membership table should still hold the entry (status DEAD).
    const afterLeft = nodeA.getMembership().get(idB);
    expect(afterLeft).toBeDefined();
    expect(afterLeft!.status).toBe('DEAD');
  }, 30000);

  it('keeps the entry in the membership map after the leave (not pruned)', async () => {
    cluster = await createCluster({
      size: 2,
      transport: 'in-memory',
      autoStart: true,
      startupDelay: 50,
    });

    expect(await cluster.waitForConvergence(10000)).toBe(true);

    const nodeA = cluster.getNode(0);
    const nodeB = cluster.getNode(1);
    const idB = nodeB.id;

    await nodeB.stop();

    // Allow gossip to land.
    await new Promise(r => setTimeout(r, 200));

    // The departed node's entry should still be present (just not ALIVE).
    // Pruning is the responsibility of `pruneDeadNodes()` and runs against
    // a configurable maxAge -- it is not automatic on leave.
    const entry = nodeA.getMembership().get(idB);
    expect(entry).toBeDefined();
    expect(entry!.status).not.toBe('ALIVE');
  }, 30000);
});
