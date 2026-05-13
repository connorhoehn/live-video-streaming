/**
 * Integration test: Raft registry with single-node cluster.
 *
 * Verifies that Cluster.create() with registry type='raft' properly initializes
 * and starts the raftNode, and that a single-node cluster can successfully
 * elect itself as leader (hub#1105, handoff #252 from message-queue).
 */

import { Cluster } from '../../../src/cluster/Cluster';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('Raft single-node integration', () => {
  jest.setTimeout(15000);

  it('should elect leader in single-node cluster with in-memory transport', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'raft-test-'));

    const cluster = await Cluster.create({
      nodeId: 'test-node-0',
      topic: 'test-cluster',
      transport: { type: 'in-memory' },
      pubsub: { type: 'memory' },
      registry: {
        type: 'raft',
        raftConfig: {
          dataDir: tmpDir,
          snapshotThreshold: 1000,
          maxBatchSize: 100,
          preVoteEnabled: true,
          leaseReadEnabled: false,
          maxClockDriftMs: 50,
          staleReadsAllowed: false,
          proposalTimeoutMs: 5000,
          timerConfig: {
            electionTimeoutMinMs: 200,
            electionTimeoutMaxMs: 400,
            heartbeatIntervalMs: 50,
          },
        },
      },
    });

    await cluster.start();

    // Wait for leader election (should happen within election timeout window)
    const start = Date.now();
    let elected = false;
    while (Date.now() - start < 2000) {
      const raftNode = (cluster.registry as any).raftNode;
      if (raftNode.isLeader()) {
        elected = true;
        expect(raftNode.getLeaderId()).toBe('test-node-0');
        expect(raftNode.role).toBe('leader');
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(elected).toBe(true);

    await cluster.stop();
    await fs.rm(tmpDir, { recursive: true });
  });

  it('should elect leader in single-node cluster with TCP transport', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'raft-test-'));

    const cluster = await Cluster.create({
      nodeId: 'test-node-1',
      topic: 'test-cluster',
      transport: { type: 'tcp', port: 19001, seedNodes: [] },
      pubsub: { type: 'memory' },
      registry: {
        type: 'raft',
        raftConfig: {
          dataDir: tmpDir,
          snapshotThreshold: 1000,
          maxBatchSize: 100,
          preVoteEnabled: true,
          leaseReadEnabled: false,
          maxClockDriftMs: 50,
          staleReadsAllowed: false,
          proposalTimeoutMs: 5000,
          timerConfig: {
            electionTimeoutMinMs: 500,
            electionTimeoutMaxMs: 1500,
            heartbeatIntervalMs: 50,
          },
        },
      },
    });

    await cluster.start();

    // Wait for leader election
    const start = Date.now();
    let elected = false;
    while (Date.now() - start < 3000) {
      const raftNode = (cluster.registry as any).raftNode;
      if (raftNode.isLeader()) {
        elected = true;
        expect(raftNode.getLeaderId()).toBe('test-node-1');
        expect(raftNode.currentTerm).toBeGreaterThan(0);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(elected).toBe(true);

    await cluster.stop();
    await fs.rm(tmpDir, { recursive: true });
  });
});
