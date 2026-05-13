/**
 * Integration test: Raft registry with multi-node cluster.
 *
 * Verifies that Cluster.create() with registry type='raft' and explicit
 * clusterMembers properly initializes multi-node Raft clusters with
 * successful leader election (hub#1106, message-queue handoff #254).
 */

import { Cluster } from '../../../src/cluster/Cluster';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('Raft multi-node integration', () => {
  jest.setTimeout(45000);

  it('should elect leader in 3-node cluster with explicit clusterMembers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'raft-multi-'));
    const nodeIds = ['test-node-0', 'test-node-1', 'test-node-2'];
    const clusters: Cluster[] = [];

    try {
      // Create 3 nodes
      for (let i = 0; i < 3; i++) {
        const cluster = await Cluster.create({
          nodeId: nodeIds[i],
          topic: 'test-cluster',
          transport: {
            type: 'tcp',
            port: 19100 + i,
            seedNodes: i === 0 ? [] : ['127.0.0.1:19100'],
          },
          pubsub: { type: 'memory' },
          registry: {
            type: 'raft',
            raftConfig: {
              dataDir: `${tmpDir}/node-${i}`,
              snapshotThreshold: 1000,
              maxBatchSize: 100,
              preVoteEnabled: true,
              leaseReadEnabled: false,
              maxClockDriftMs: 50,
              staleReadsAllowed: false,
              proposalTimeoutMs: 5000,
              // Key fix: explicit clusterMembers with node IDs
              clusterMembers: nodeIds,
              timerConfig: {
                electionTimeoutMinMs: 500,
                electionTimeoutMaxMs: 1500,
                heartbeatIntervalMs: 50,
              },
            },
          },
        });
        clusters.push(cluster);
      }

      // Start all nodes
      for (const cluster of clusters) {
        await cluster.start();
      }

      // Wait for cluster membership to establish (all nodes see each other)
      const start = Date.now();
      let membershipReady = false;
      while (Date.now() - start < 5000) {
        const aliveMembers = clusters[0].clusterManager.getAliveMembers();
        if (aliveMembers.length >= 2) {
          // Node 0 sees at least 2 other nodes
          membershipReady = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(membershipReady).toBe(true);

      // Wait for Raft leader election
      let leaderElected = false;
      let leaderId: string | null = null;
      const electionStart = Date.now();

      while (Date.now() - electionStart < 10000) {
        for (const cluster of clusters) {
          const raftNode = (cluster.registry as any).raftNode;
          if (raftNode.isLeader()) {
            leaderElected = true;
            leaderId = raftNode.getLeaderId();
            break;
          }
          const nodeLeaderId = raftNode.getLeaderId();
          if (nodeLeaderId) {
            leaderElected = true;
            leaderId = nodeLeaderId;
            break;
          }
        }
        if (leaderElected) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(leaderElected).toBe(true);
      expect(leaderId).toMatch(/test-node-[0-2]/);

      // Verify exactly one leader
      const leaders = clusters.filter((c) => (c.registry as any).raftNode.isLeader());
      expect(leaders.length).toBe(1);

      // Verify all nodes agree on the leader
      const leaderIds = clusters.map((c) => (c.registry as any).raftNode.getLeaderId());
      expect(new Set(leaderIds).size).toBe(1);
      expect(leaderIds[0]).toBe(leaderId);

    } finally {
      // Cleanup in reverse order
      for (let i = clusters.length - 1; i >= 0; i--) {
        try {
          await clusters[i].stop();
        } catch (err) {
          // Best-effort cleanup
        }
      }
      try {
        await fs.rm(tmpDir, { recursive: true });
      } catch (err) {
        // Best-effort cleanup
      }
      // Give TCP sockets time to fully close
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
});
