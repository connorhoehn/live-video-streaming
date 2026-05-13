/**
 * examples/cluster-facade — two clusters side-by-side: Memory vs Raft.
 *
 * This demo shows that swapping consistency models is a one-line config
 * change. The same Cluster facade, the same router.claim() API, the same
 * downstream code — just a different `registry` config.
 *
 *   Memory (eventual):  registry: { type: 'memory' }
 *   Raft   (strong):    registry: { type: 'raft', raftConfig: { dataDir, ... } }
 *
 * Compare with examples/cluster-collab/run.ts: that file is ~470 lines
 * because it wires PubSub + ClusterManager + Registry + Sync + Router +
 * AutoReclaim + Election by hand. This file uses the facade for everything.
 *
 * Run with: `npx tsx examples/cluster-facade/run.ts`
 */

import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { Cluster } from '../../src/cluster/Cluster';
import { InMemoryAdapter } from '../../src/transport/adapters/InMemoryAdapter';
import { DEFAULT_RAFT_CONFIG } from '../../src/cluster/raft/types';

async function main(): Promise<void> {

  // =========================================================================
  // PART 1: Memory registry (eventual consistency)
  // =========================================================================
  console.log('='.repeat(60));
  console.log('--- PART 1: Memory registry (eventual consistency) ---');
  console.log('='.repeat(60));

  const nodeIds = ['node-A', 'node-B', 'node-C'];

  const memoryClusters = await Promise.all(
    nodeIds.map((nodeId) =>
      Cluster.create({
        nodeId,
        topic: 'demo.entities',
        pubsub: { type: 'memory' },
        registry: { type: 'memory' },       // <-- eventual consistency
      })
    )
  );

  await Promise.all(memoryClusters.map((c) => c.start()));
  await new Promise((r) => setTimeout(r, 50));

  // Cross-link membership for in-memory PubSub delivery.
  for (const c of memoryClusters) {
    for (const peer of memoryClusters) {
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

  // Each node claims its own resource.
  const memHandles = await Promise.all(
    memoryClusters.map((c, i) => c.router.claim(`resource-${i}`))
  );
  for (const h of memHandles) {
    console.log(`  claimed ${h.resourceId} on ${h.ownerNodeId}`);
  }
  await new Promise((r) => setTimeout(r, 100));

  console.log('\n  [router state per node]');
  for (const c of memoryClusters) {
    const all = c.router.getAllResources();
    const summary = all
      .map((h) => `${h.resourceId}->${h.ownerNodeId}`)
      .sort()
      .join(', ');
    console.log(`  ${c.router.nodeId}: ${summary}`);
  }

  await Promise.all(memoryClusters.map((c) => c.stop()));
  InMemoryAdapter.clearRegistry();
  console.log('  all memory-cluster nodes stopped\n');

  // =========================================================================
  // PART 2: Raft registry (strong consistency)
  //
  // The ONLY config difference: registry type changes from 'memory' to 'raft'.
  // Everything else — router, lock, placement — works identically.
  // =========================================================================
  console.log('='.repeat(60));
  console.log('--- PART 2: Raft registry (strong consistency) ---');
  console.log('='.repeat(60));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'facade-raft-'));
  const raftNodeIds = ['raft-A', 'raft-B', 'raft-C'];

  const raftClusters = await Promise.all(
    raftNodeIds.map((nodeId) =>
      Cluster.create({
        nodeId,
        topic: 'demo.raft-entities',
        pubsub: { type: 'memory' },
        registry: {
          type: 'raft',                      // <-- strong consistency
          raftConfig: {
            ...DEFAULT_RAFT_CONFIG,
            dataDir: path.join(tmpDir, nodeId),
          },
        },
        autoReclaim: false,                  // Raft handles replication — no auto-reclaim needed
      })
    )
  );

  await Promise.all(raftClusters.map((c) => c.start()));

  // Wait for Raft cluster convergence (gossip + leader election).
  console.log('  waiting for cluster convergence + leader election...');
  await new Promise((r) => setTimeout(r, 2000));

  // Each node claims a resource through the router. Under Raft, the claim
  // goes through the RaftEntityRegistry → RaftNode.propose() → committed
  // to a majority before the router.claim() call resolves. No sync delay.
  for (let i = 0; i < raftClusters.length; i++) {
    try {
      const h = await raftClusters[i].router.claim(`raft-resource-${i}`);
      console.log(`  claimed ${h.resourceId} on ${h.ownerNodeId}`);
    } catch (err: any) {
      // Followers forward to the leader — but if we hit an error, log it.
      console.log(`  ${raftNodeIds[i]}: claim forwarded or deferred (${err.message})`);
    }
  }

  // No sync delay needed — Raft commits are immediately visible on all nodes.
  console.log('\n  [router state per node — immediately consistent]');
  for (const c of raftClusters) {
    const all = c.router.getAllResources();
    const summary = all
      .map((h) => `${h.resourceId}->${h.ownerNodeId}`)
      .sort()
      .join(', ');
    console.log(`  ${c.router.nodeId}: ${summary || '(pending replication)'}`);
  }

  await Promise.all(raftClusters.map((c) => c.stop()));
  InMemoryAdapter.clearRegistry();

  // Clean up temp data.
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

  console.log('  all raft-cluster nodes stopped');

  // =========================================================================
  // Summary
  // =========================================================================
  console.log('\n' + '='.repeat(60));
  console.log('--- SUMMARY ---');
  console.log('='.repeat(60));
  console.log('  Memory: eventual consistency, needs SyncAdapter + convergence delay');
  console.log('  Raft:   strong consistency, commits to majority before resolving');
  console.log('  Config difference: registry.type = "memory" vs "raft"');
  console.log('  Everything downstream (router, lock, placement) is unchanged.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
