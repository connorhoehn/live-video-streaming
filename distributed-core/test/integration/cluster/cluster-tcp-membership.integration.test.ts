/**
 * v0.4.1 — Cluster.create({ transport: { type: 'tcp' } }) integration test.
 *
 * Spec: docs/specs/v0.4-cluster-network-transport.md (Option a, T-01)
 *
 * Boots three Cluster instances — each backed by its own real TCPAdapter
 * for cluster gossip — wires them together with mutual seed pointers, and
 * asserts they converge into a single 3-member membership view in <5s.
 *
 * The PubSub fabric is left as `{ type: 'memory' }` because we are only
 * exercising the gossip / membership path here; the v0.4.1 deliverable is
 * a real network transport for the *cluster-internal* fabric, independent
 * of application-level pubsub.
 */

import { Cluster } from '../../../src/cluster/Cluster';
import { getFreePort } from '../../helpers/netHelpers';

jest.setTimeout(20000);

const CONVERGENCE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 50;

async function waitForConvergence(
  clusters: Cluster[],
  expected: number,
  timeoutMs = CONVERGENCE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const allConverged = clusters.every(
      (c) => c.clusterManager.getAliveMembers().length === expected,
    );
    if (allConverged) return;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  const sizes = clusters.map((c) => c.clusterManager.getAliveMembers().length);
  throw new Error(
    `TCP cluster did not converge to ${expected} members within ${timeoutMs}ms. ` +
      `Observed sizes: [${sizes.join(', ')}]`,
  );
}

describe('Cluster v0.4.1: 3-node TCP membership convergence', () => {
  const clusters: Cluster[] = [];

  afterEach(async () => {
    // Stop in reverse so seed nodes shut down last.
    for (const c of clusters.slice().reverse()) {
      try {
        if (c.isStarted()) await c.stop();
      } catch {
        // best-effort teardown — surface only the convergence failure
      }
    }
    clusters.length = 0;
  });

  it('three Cluster.create({ transport: { type: "tcp" } }) instances converge to a 3-member view', async () => {
    // Reserve three ephemeral ports up front so we can wire the seed list
    // *before* the listeners actually bind. See docs/specs §6 — the cluster
    // facade dials seeds during ClusterCommunication.joinCluster().
    const port1 = await getFreePort();
    const port2 = await getFreePort();
    const port3 = await getFreePort();
    const seedAddr = `127.0.0.1:${port1}`;

    // Bootstrap node — has no seeds.
    const c1 = await Cluster.create({
      nodeId: 'tcp-node-1',
      topic: 'v0.4.1-tcp-membership',
      pubsub: { type: 'memory' },
      registry: { type: 'memory' },
      transport: {
        type: 'tcp',
        address: '127.0.0.1',
        port: port1,
      },
      autoReclaim: false,
      failureDetection: { heartbeatMs: 200, deadTimeoutMs: 4000 },
    });
    clusters.push(c1);

    const c2 = await Cluster.create({
      nodeId: 'tcp-node-2',
      topic: 'v0.4.1-tcp-membership',
      pubsub: { type: 'memory' },
      registry: { type: 'memory' },
      transport: {
        type: 'tcp',
        address: '127.0.0.1',
        port: port2,
        seedNodes: [seedAddr],
      },
      autoReclaim: false,
      failureDetection: { heartbeatMs: 200, deadTimeoutMs: 4000 },
    });
    clusters.push(c2);

    const c3 = await Cluster.create({
      nodeId: 'tcp-node-3',
      topic: 'v0.4.1-tcp-membership',
      pubsub: { type: 'memory' },
      registry: { type: 'memory' },
      transport: {
        type: 'tcp',
        address: '127.0.0.1',
        port: port3,
        seedNodes: [seedAddr],
      },
      autoReclaim: false,
      failureDetection: { heartbeatMs: 200, deadTimeoutMs: 4000 },
    });
    clusters.push(c3);

    // Sanity: the resolved transport is actually a TCPAdapter, not the
    // legacy InMemoryAdapter the facade used in v0.3.x / v0.4.0.
    expect(c1.clusterManager.transport.constructor.name).toBe('TCPAdapter');
    expect(c2.clusterManager.transport.constructor.name).toBe('TCPAdapter');
    expect(c3.clusterManager.transport.constructor.name).toBe('TCPAdapter');

    // Start the bootstrap first; downstream nodes need its listener up
    // before they JOIN.
    await c1.start();
    await c2.start();
    await c3.start();

    await waitForConvergence([c1, c2, c3], 3);

    for (const c of clusters) {
      const ids = c.clusterManager
        .getAliveMembers()
        .map((m) => m.id)
        .sort();
      expect(ids).toEqual(['tcp-node-1', 'tcp-node-2', 'tcp-node-3']);
    }
  });
});
