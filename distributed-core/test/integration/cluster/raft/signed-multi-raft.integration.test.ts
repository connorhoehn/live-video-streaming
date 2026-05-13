/**
 * Signed multi-Raft integration test.
 *
 * Exercises RPC payload signing across multiple Raft groups in a single
 * cluster. Each group independently elects a leader and commits entries,
 * all through signed RPCs.
 *
 * This test combines the `multiGroup` harness option with the `signer`
 * config to verify that the signing/verification path works correctly
 * when the RaftRpcRouter demultiplexes signed payloads by groupId.
 */

import { RaftClusterHarness } from '../../../harnesses/raft-cluster-harness';
import { KeyManager } from '../../../../src/identity/KeyManager';
import { RotatingKeyManager } from '../../../../src/identity/RotatingKeyManager';
import type { RaftGroup } from '../../../../src/cluster/raft/multi/RaftGroup';
import type { EntityStateMachine } from '../../../../src/cluster/raft/state/EntityStateMachine';
import type { EntityCommand } from '../../../../src/cluster/raft/types';
import type { EntityRecord } from '../../../../src/cluster/entity/types';

jest.setTimeout(30_000);

function makeEntityCommand(
  groupId: string,
  seq: number,
  nodeId: string,
): EntityCommand {
  return {
    type: 'entity-update',
    update: {
      entityId: `${groupId}-entity-${seq}`,
      ownerNodeId: nodeId,
      version: 0,
      timestamp: Date.now(),
      operation: 'CREATE',
      metadata: { groupId, seq },
    },
  };
}

// ---------------------------------------------------------------------------
// Scenario 1: multi-group proposals with signed RPCs
// ---------------------------------------------------------------------------

describe('signed multi-Raft — 3 groups in 3-node cluster', () => {
  let harness: RaftClusterHarness;

  afterEach(async () => {
    await harness.stop();
  });

  it('each group independently commits entries with signed RPCs', async () => {
    const km = new KeyManager();
    const groupIds = ['g0', 'g1', 'g2'];

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: km },
      multiGroup: {
        groups: groupIds.map((groupId) => ({ groupId })),
      },
    });
    await harness.start();

    // Wait for all groups to elect leaders.
    const leaders = await harness.waitForAllGroupLeaders(groupIds);

    // Propose 5 entries per group.
    const ENTRIES = 5;
    for (const gid of groupIds) {
      const { group, nodeIndex } = leaders.get(gid)!;
      const nodeId = harness.nodes[nodeIndex].id;
      for (let seq = 0; seq < ENTRIES; seq++) {
        await group.propose(makeEntityCommand(gid, seq, nodeId));
      }
    }

    // Verify per-group isolation: each group's state machine has only
    // its own entities.
    for (const gid of groupIds) {
      const { group } = leaders.get(gid)!;
      const sm = group.getStateMachine() as unknown as EntityStateMachine;
      const entities = sm.getAllKnownEntities();
      const groupEntities = entities.filter(
        (e: EntityRecord) => e.metadata?.groupId === gid,
      );
      expect(groupEntities.length).toBe(ENTRIES);
    }

    // Cross-group isolation.
    const g0sm = leaders.get('g0')!.group.getStateMachine() as unknown as EntityStateMachine;
    expect(g0sm.getEntity('g1-entity-0')).toBeNull();
  });

  it('RotatingKeyManager rotation works across multi-Raft groups', async () => {
    const rkm = new RotatingKeyManager({ gracePeriodMs: 30_000 });
    const groupIds = ['ga', 'gb'];

    harness = new RaftClusterHarness(3, {
      raftConfig: { signer: rkm },
      multiGroup: {
        groups: groupIds.map((groupId) => ({ groupId })),
      },
    });
    await harness.start();

    const leaders = await harness.waitForAllGroupLeaders(groupIds);

    // Propose before rotation.
    for (const gid of groupIds) {
      const { group, nodeIndex } = leaders.get(gid)!;
      const nodeId = harness.nodes[nodeIndex].id;
      await group.propose(makeEntityCommand(gid, 0, nodeId));
    }

    // Rotate keys.
    rkm.rotate();

    // Propose after rotation — old keys still valid during grace period.
    for (const gid of groupIds) {
      const { group, nodeIndex } = leaders.get(gid)!;
      const nodeId = harness.nodes[nodeIndex].id;
      await group.propose(makeEntityCommand(gid, 1, nodeId));
    }

    // Verify both rounds of entities exist.
    for (const gid of groupIds) {
      const { group } = leaders.get(gid)!;
      const sm = group.getStateMachine() as unknown as EntityStateMachine;
      expect(sm.getEntity(`${gid}-entity-0`)).not.toBeNull();
      expect(sm.getEntity(`${gid}-entity-1`)).not.toBeNull();
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 3: per-node key pairs across multi-Raft groups
  // -------------------------------------------------------------------------

  /**
   * The earlier scenarios share a single KeyManager across all nodes
   * AND across all Raft groups hosted by each node. This scenario
   * gives every node its own KeyManager (different private key per
   * node) — the cross-node verification path that matches production.
   *
   * Multi-Raft adds a complication: each node hosts N RaftRpcRouters
   * (one per group), and they share the node's signer. The signature
   * carries the public key in `signedBy`, so verifiers across groups
   * still do not need a shared keystore — but this test asserts the
   * end-to-end path explicitly.
   */
  it('per-node KeyManagers verify across multi-Raft groups', async () => {
    const groupIds = ['g0', 'g1', 'g2'];
    harness = new RaftClusterHarness(3, {
      multiGroup: { groups: groupIds.map((groupId) => ({ groupId })) },
      signerFactory: () => new KeyManager(),
    });
    await harness.start();

    const leaders = await harness.waitForAllGroupLeaders(groupIds);

    // One proposal per group through that group's leader.
    for (const gid of groupIds) {
      const { group, nodeIndex } = leaders.get(gid)!;
      const nodeId = harness.nodes[nodeIndex].id;
      await group.propose(makeEntityCommand(gid, 0, nodeId));
    }

    // Each group's state machine must see its own entry. Cross-group
    // isolation is preserved AND signatures verified — if any cross-
    // node verification had failed, the AppendEntries would have been
    // silently dropped and the entries would not have committed.
    for (const gid of groupIds) {
      const { group } = leaders.get(gid)!;
      const sm = group.getStateMachine() as unknown as EntityStateMachine;
      expect(sm.getEntity(`${gid}-entity-0`)).not.toBeNull();
    }
  });
});
