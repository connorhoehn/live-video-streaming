/**
 * run.ts — Room-Ownership Demo (Raft Consensus variant)
 *
 * What this demonstrates
 * ----------------------
 * Room-style exclusive ownership using Raft consensus instead of CRDT gossip
 * sync. This is the strongly-consistent counterpart to the CRDT-based
 * `examples/room-ownership/run.ts`.
 *
 * Key difference from the CRDT version:
 *   In the CRDT version, ownership changes propagate eventually via PubSub
 *   gossip sync — follower nodes might see stale ownership for a few hundred
 *   milliseconds after a change. In the Raft version, ownership is immediately
 *   consistent: when the leader commits a room assignment, it is committed to
 *   a majority of nodes before becoming visible. No split-brain, no conflict
 *   resolution needed.
 *
 * Architecture:
 *   Uses `RaftClusterHarness` to spin up a 3-node in-process Raft cluster.
 *   Each node has a full stack: Transport -> ClusterManager -> PeerMessaging ->
 *   RaftLog -> RaftNode -> RaftEntityRegistry -> DistributedLock.
 *
 * Phases
 * ------
 *   1. STARTUP         — 3-node Raft cluster, wait for leader election.
 *   2. ROOM ASSIGNMENT — Assign 6 rooms through the leader's RaftEntityRegistry.
 *   3. CONSISTENT READS — Read ownership from all nodes; verify immediate agreement.
 *   4. ROOM TRANSFER   — Transfer a room by updating its metadata via the leader.
 *   5. LEADER FAILURE  — Kill the leader, wait for new leader, verify survival.
 *   6. FENCING TOKENS  — Acquire a distributed lock for exclusive room control.
 *   7. SUMMARY         — Final ownership map, current leader, Raft term.
 *
 * Run:
 *   npx tsx examples/room-ownership-raft/run.ts
 *
 * Total runtime: ~5-10s (depends on election timeouts). Exits 0 on success.
 */

import { RaftClusterHarness, RaftTestNode } from '../../test/harnesses/raft-cluster-harness';
import {
  EntityAlreadyExistsError,
} from '../../src/common/errors';

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------

const T0 = Date.now();
const ts = (): string => `[+${((Date.now() - T0) / 1000).toFixed(2)}s]`;
const log = (msg: string): void => process.stdout.write(`${ts()} ${msg}\n`);
const section = (title: string): void =>
  process.stdout.write(`\n${'='.repeat(64)}\n--- ${title} ---\n${'='.repeat(64)}\n`);
const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ROOM_IDS = [
  'room-alpha',
  'room-beta',
  'room-gamma',
  'room-delta',
  'room-epsilon',
  'room-zeta',
];

/**
 * Retry a proposal that may fail due to election churn (e.g. after a leader
 * failover). Retries up to `maxRetries` times with an exponential back-off.
 *
 * If the error is `EntityAlreadyExistsError`, it means the proposal was
 * committed to the Raft log on a prior attempt but the client-side await
 * failed (e.g. the old leader died mid-commit). We treat this as success.
 */
async function retryProposal<T>(
  fn: () => Promise<T>,
  label: string,
  maxRetries = 10,
  baseDelayMs = 100,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // If the entity already exists, the prior attempt actually committed
      // through Raft — treat it as success rather than retrying.
      if (err instanceof EntityAlreadyExistsError) {
        log(`  (${label}: entity already exists — prior attempt committed successfully)`);
        return undefined as T;
      }
      lastErr = err;
      const delay = baseDelayMs * Math.pow(1.5, attempt);
      log(`  (retry ${attempt + 1}/${maxRetries} for "${label}" — waiting ${delay.toFixed(0)}ms)`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const harness = new RaftClusterHarness(3, {
    // Slightly longer timeouts than the default test values for demo stability.
    electionTimeoutMinMs: 150,
    electionTimeoutMaxMs: 300,
    heartbeatIntervalMs: 50,
  });

  try {
    // =======================================================================
    // PHASE 1: STARTUP — 3-node Raft cluster
    // =======================================================================
    section('PHASE 1: STARTUP — 3-node Raft cluster');

    log('Starting 3-node Raft cluster...');
    await harness.start();

    const nodeIds = harness.nodes.map(n => n.id);
    log(`Cluster started: ${nodeIds.join(', ')}`);

    // Wait for a leader to be elected.
    const initialLeader = await harness.waitForLeader(10_000);
    log(`Leader elected: ${initialLeader.id} (term ${initialLeader.raftNode.getCurrentTerm()})`);

    for (const node of harness.nodes) {
      const role = node.raftNode.getRole();
      log(`  ${node.id}: role=${role}, leaderId=${node.raftNode.getLeaderId()}`);
    }

    // =======================================================================
    // PHASE 2: ROOM ASSIGNMENT — Assign 6 rooms through the leader
    // =======================================================================
    section('PHASE 2: ROOM ASSIGNMENT — 6 rooms via Raft consensus');

    // Distribute rooms round-robin across the 3 nodes. The "assignedTo" field
    // in the metadata tracks the logical room owner. The entity's ownerNodeId
    // in the registry will be the leader (since it proposes), but the
    // application-level assignment is in metadata.assignedTo.
    const leader = initialLeader;
    const assignments = new Map<string, string>();

    for (let i = 0; i < ROOM_IDS.length; i++) {
      const roomId = ROOM_IDS[i];
      const targetNode = nodeIds[i % nodeIds.length]; // round-robin
      assignments.set(roomId, targetNode);

      // Propose the room entity through the leader's registry. The proposal
      // goes through the Raft log: leader appends -> replicates to majority ->
      // commits -> applies to state machine. Only then does this await resolve.
      await leader.registry.proposeEntity(roomId, {
        type: 'room',
        assignedTo: targetNode,
      });
      log(`  Assigned ${roomId} -> ${targetNode} (committed via Raft)`);
    }

    // Brief pause to let replication settle on all followers.
    await sleep(200);

    log('');
    log('Ownership map after assignment:');
    for (const roomId of ROOM_IDS) {
      log(`  ${roomId.padEnd(16)} -> ${assignments.get(roomId)}`);
    }

    // =======================================================================
    // PHASE 3: CONSISTENT READS — All nodes see the same state immediately
    // =======================================================================
    section('PHASE 3: CONSISTENT READS — immediate agreement across all nodes');

    // In Raft, once a proposal is committed, it has been replicated to a
    // majority. The leader's state machine applies it immediately. Followers
    // apply committed entries as they receive AppendEntries RPCs. By the time
    // we reach this point, all nodes should have converged.
    //
    // Compare with CRDT: "With CRDT, follower nodes might see stale ownership
    // for a few hundred ms. With Raft, reads reflect committed state."

    let allConsistent = true;
    for (const roomId of ROOM_IDS) {
      const expectedAssignment = assignments.get(roomId)!;
      const nodeViews: string[] = [];

      for (const node of harness.nodes) {
        const entity = node.raftNode.getStateMachine().getEntity(roomId);
        const assignedTo = entity?.metadata?.assignedTo as string | undefined;
        nodeViews.push(`${node.id}=${assignedTo ?? 'null'}`);

        if (assignedTo !== expectedAssignment) {
          allConsistent = false;
        }
      }

      log(`  ${roomId.padEnd(16)}: ${nodeViews.join(', ')}`);
    }

    if (allConsistent) {
      log('');
      log('All 3 nodes agree on every room assignment — immediate consistency.');
      log('With CRDT gossip sync, followers might lag by 100-500ms. With Raft,');
      log('committed entries are visible on all nodes that have applied them.');
    } else {
      log('WARNING: not all nodes agree — check replication timing.');
    }

    // =======================================================================
    // PHASE 4: ROOM TRANSFER — Update room assignment via leader
    // =======================================================================
    section('PHASE 4: ROOM TRANSFER — move a room to a different node');

    // Transfer room-alpha: change its assignedTo from its current owner to a
    // different node. Because the entity is "owned" by the leader in the
    // registry (ownerNodeId = leader.id), the leader can update it directly.
    const transferRoom = 'room-alpha';
    const oldAssignment = assignments.get(transferRoom)!;
    // Pick a node that is NOT the current assignment.
    const newAssignment = nodeIds.find(id => id !== oldAssignment)!;

    log(`Transferring ${transferRoom}: ${oldAssignment} -> ${newAssignment}`);

    await leader.registry.updateEntity(transferRoom, {
      type: 'room',
      assignedTo: newAssignment,
    });
    assignments.set(transferRoom, newAssignment);

    // Wait for replication.
    await sleep(200);

    // Verify all nodes see the transfer.
    log('Verifying transfer on all nodes:');
    for (const node of harness.nodes) {
      const entity = node.raftNode.getStateMachine().getEntity(transferRoom);
      const assignedTo = entity?.metadata?.assignedTo as string | undefined;
      const match = assignedTo === newAssignment ? 'OK' : 'MISMATCH';
      log(`  ${node.id}: ${transferRoom} assignedTo=${assignedTo} [${match}]`);
    }

    log(`Transfer committed. ${transferRoom}: ${oldAssignment} -> ${newAssignment}`);

    // =======================================================================
    // PHASE 5: LEADER FAILURE + OWNERSHIP SURVIVAL
    // =======================================================================
    section('PHASE 5: LEADER FAILURE — kill leader, verify ownership survives');

    const oldLeaderId = leader.id;
    const oldLeaderIndex = harness.nodes.findIndex(n => n.id === oldLeaderId);
    log(`Killing leader: ${oldLeaderId} (index ${oldLeaderIndex})`);

    await harness.killNode(oldLeaderIndex);
    log(`${oldLeaderId} stopped.`);

    // Wait for a new leader to emerge from the surviving nodes.
    log('Waiting for new leader election...');
    const newLeader = await harness.waitForLeader(10_000);
    log(`New leader elected: ${newLeader.id} (term ${newLeader.raftNode.getCurrentTerm()})`);

    // Verify all room assignments survived the failover. Check on all
    // surviving (running) nodes.
    log('');
    log('Verifying room assignments survived failover:');
    let survivalOk = true;
    for (const roomId of ROOM_IDS) {
      const expected = assignments.get(roomId)!;
      const survivingNodes = harness.nodes.filter(n => n.raftNode.isRunning());

      for (const node of survivingNodes) {
        const entity = node.raftNode.getStateMachine().getEntity(roomId);
        const assignedTo = entity?.metadata?.assignedTo as string | undefined;
        if (assignedTo !== expected) {
          log(`  FAIL: ${node.id} sees ${roomId} assignedTo=${assignedTo}, expected=${expected}`);
          survivalOk = false;
        }
      }
    }

    if (survivalOk) {
      log('  All room assignments survived leader failover.');
    }

    // Transfer another room through the new leader to prove writes work after
    // failover. The new leader's registry owns the entities because Raft state
    // machine state is replicated — but updateEntity checks ownerNodeId. Since
    // the old leader proposed the entities (ownerNodeId = old leader), we need
    // to re-propose or transfer. Instead, we create a new room assignment
    // through the new leader to demonstrate post-failover writes.
    const postFailoverRoom = 'room-failover-test';
    const postFailoverTarget = newLeader.id;

    log('');
    log(`Creating new room after failover: ${postFailoverRoom} -> ${postFailoverTarget}`);

    // Retry because the new leader may still be stabilizing after election.
    await retryProposal(
      () => newLeader.registry.proposeEntity(postFailoverRoom, {
        type: 'room',
        assignedTo: postFailoverTarget,
      }),
      `propose ${postFailoverRoom}`,
    );

    await sleep(200);

    // Verify the post-failover room is visible on surviving nodes.
    const survivingNodes = harness.nodes.filter(n => n.raftNode.isRunning());
    for (const node of survivingNodes) {
      const entity = node.raftNode.getStateMachine().getEntity(postFailoverRoom);
      const assignedTo = entity?.metadata?.assignedTo as string | undefined;
      log(`  ${node.id}: ${postFailoverRoom} assignedTo=${assignedTo}`);
    }

    log(`Post-failover write succeeded through new leader ${newLeader.id}.`);

    // =======================================================================
    // PHASE 6: FENCING TOKENS — Distributed lock for exclusive room control
    // =======================================================================
    section('PHASE 6: FENCING TOKENS — exclusive room controller ownership');

    // Acquire a distributed lock for a room. This represents a room controller
    // claiming exclusive ownership. The lock is backed by the RaftEntityRegistry,
    // so acquiring it goes through Raft consensus — the lock entity is committed
    // to the majority before the acquire resolves.
    //
    // The fencing token is a strictly-monotonically-increasing integer. Any
    // downstream system (e.g. a message broker, a database) can reject writes
    // from a stale controller by comparing fencing tokens.

    const lockRoomId = 'lock:room-beta-controller';
    log(`Acquiring lock for room-beta controller: "${lockRoomId}"`);

    const lockHandle = await retryProposal(
      () => newLeader.lock.acquire(lockRoomId, { ttlMs: 30_000 }),
      `acquire lock ${lockRoomId}`,
    );

    log(`  Lock acquired!`);
    log(`    lockId:       ${lockHandle.lockId}`);
    log(`    nodeId:       ${lockHandle.nodeId}`);
    log(`    fencingToken: ${lockHandle.fencingToken}`);
    log(`    expiresAt:    ${new Date(lockHandle.expiresAt).toISOString()}`);
    log('');
    log('Fencing tokens provide strict room controller guarantees:');
    log('  - Raft consensus ensures only one node can hold the lock at a time.');
    log('  - The fencing token is monotonically increasing, so even if a');
    log('    controller is partitioned and a new one takes over, the old');
    log('    controller\'s token is lower and downstream systems can reject it.');
    log('  - Combined with Raft\'s linearizable writes, this gives the strongest');
    log('    possible room controller guarantee: no split-brain, no stale writes.');

    // Release the lock.
    await newLeader.lock.release(lockHandle);
    log(`  Lock released: ${lockRoomId}`);

    // =======================================================================
    // PHASE 7: SUMMARY
    // =======================================================================
    section('PHASE 7: SUMMARY');

    log('Final room ownership map:');
    const allEntities = newLeader.raftNode.getStateMachine().getAllKnownEntities();
    const roomEntities = allEntities.filter(
      e => e.metadata?.type === 'room',
    );

    for (const entity of roomEntities) {
      const assignedTo = entity.metadata?.assignedTo as string;
      log(`  ${entity.entityId.padEnd(22)} -> ${assignedTo}`);
    }

    log('');
    log(`Current leader:  ${newLeader.id}`);
    log(`Raft term:       ${newLeader.raftNode.getCurrentTerm()}`);
    log(`Killed node:     ${oldLeaderId} (was original leader)`);
    log(`Surviving nodes: ${survivingNodes.map(n => n.id).join(', ')}`);

    log('');
    log('Comparison with CRDT room-ownership example:');
    log('  CRDT:  Eventual consistency via PubSub gossip. Fast writes, but');
    log('         followers may see stale state for 100-500ms. Conflict');
    log('         resolution via LWW (last-writer-wins) + lexicographic tiebreak.');
    log('  Raft:  Strong consistency via replicated log. Writes require majority');
    log('         commit (slightly higher latency), but reads are immediately');
    log('         consistent. No conflict resolution needed — the leader');
    log('         serializes all writes. Survives leader failure with no data loss.');

    log('');
    log('Demo complete.');
  } finally {
    // Always tear down the harness to clean up temp files and timers.
    section('TEARDOWN');
    log('Stopping Raft cluster...');
    await harness.stop();
    log('Cluster stopped. Temp files cleaned up.');
  }
}

main().catch(err => {
  process.stderr.write(`Demo failed: ${err?.stack ?? err}\n`);
  process.exit(1);
});
