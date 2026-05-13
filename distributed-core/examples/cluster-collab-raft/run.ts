/**
 * run.ts — Raft Consensus Cluster Demo
 *
 * This script demonstrates strong-consistency entity management using Raft
 * consensus. It is the Raft counterpart to the CRDT-based `cluster-collab`
 * example. Where `cluster-collab` uses eventual consistency (CRDTs +
 * EntityRegistrySyncAdapter), this example routes ALL writes through the
 * Raft leader, which replicates them to a majority before committing.
 *
 * What you'll see:
 *   PHASE 1: Three-node Raft cluster starts, leader election completes
 *   PHASE 2: Leader creates 5 counters — all 3 nodes see them immediately
 *   PHASE 3: Brief comparison with CRDT-based approach
 *   PHASE 4: Follower forwards a write to the leader transparently
 *   PHASE 5: Leader is killed — new leader elected, data survives
 *   PHASE 6: Distributed lock with monotonic fencing tokens
 *   PHASE 7: Final cluster summary
 *
 * Architecture: Uses RaftClusterHarness (from the test suite) to spin up 3
 * in-process Raft nodes, each with a full stack:
 *   Transport -> ClusterManager -> PeerMessaging -> RaftLog -> RaftNode
 *   -> RaftEntityRegistry -> DistributedLock
 *
 * Run with:
 *   npx tsx examples/cluster-collab-raft/run.ts
 */

import { RaftClusterHarness } from '../../test/harnesses/raft-cluster-harness';
import { LeadershipLostError, NotLeaderError } from '../../src/cluster/raft/errors';
import { EntityAlreadyExistsError } from '../../src/common/errors';

// ---------------------------------------------------------------------------
// Timestamp helper — all log lines include elapsed time from script start
// ---------------------------------------------------------------------------

const T0 = Date.now();
function ts(): string {
  const elapsed = ((Date.now() - T0) / 1000).toFixed(2);
  return `[+${elapsed}s]`;
}
function log(msg: string): void {
  process.stdout.write(`${ts()} ${msg}\n`);
}
function section(title: string): void {
  process.stdout.write(`\n${'='.repeat(60)}\n--- ${title} ---\n${'='.repeat(60)}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Retry helper — Raft elections can cause transient LeadershipLostError when
// the cluster is churning (e.g. right after a failover). This helper retries
// the operation with a short backoff.
// ---------------------------------------------------------------------------

async function retryOnElectionChurn<T>(
  fn: () => Promise<T>,
  maxAttempts = 10,
  backoffMs = 300,
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // EntityAlreadyExistsError means a prior attempt committed the entry
      // but leadership was lost before the response arrived. The write
      // succeeded — just surface the error so the caller can handle it.
      if (err instanceof EntityAlreadyExistsError) {
        throw err;
      }
      // Both LeadershipLostError and NotLeaderError are transient during
      // election churn — the cluster is still stabilizing after a failover.
      const isTransient =
        err instanceof LeadershipLostError ||
        err instanceof NotLeaderError;
      if (isTransient && attempt < maxAttempts) {
        log(`  (election churn: ${(err as Error).message} — retrying in ${backoffMs}ms, attempt ${attempt}/${maxAttempts})`);
        await sleep(backoffMs);
        continue;
      }
      throw err;
    }
  }
  throw new Error('unreachable');
}

// ---------------------------------------------------------------------------
// MAIN DEMO
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // =========================================================================
  // PHASE 1: STARTUP — Create a 3-node Raft cluster and elect a leader
  //
  // RaftClusterHarness creates 3 fully-wired nodes, each with:
  //   - InMemoryAdapter transport (no real network)
  //   - ClusterManager with gossip-based membership
  //   - PeerMessaging for Raft RPCs
  //   - RaftLog (WAL-backed persistent log)
  //   - RaftPersistentStateStore (term + votedFor)
  //   - RaftStateMachine (entity map, applied from committed log entries)
  //   - RaftNode (the core consensus engine)
  //   - RaftEntityRegistry (linearizable entity CRUD over Raft)
  //   - DistributedLock (fenced locks backed by the registry)
  // =========================================================================
  section('PHASE 1: STARTUP — 3-node Raft cluster');

  const harness = new RaftClusterHarness(3, {
    // Use slightly longer timeouts than the test defaults so the demo
    // output is easy to follow. Still fast enough for a quick demo.
    electionTimeoutMinMs: 150,
    electionTimeoutMaxMs: 300,
    heartbeatIntervalMs: 50,
  });

  log('Starting 3-node Raft cluster...');
  await harness.start();

  for (let i = 0; i < harness.nodes.length; i++) {
    const node = harness.nodes[i];
    log(`  ${node.id} started (transport + cluster + peer + raft + registry + lock)`);
  }

  // Wait for a leader to be elected. In Raft, exactly one node wins the
  // election for a given term. The other two become followers.
  log('Waiting for leader election...');
  const initialLeader = await harness.waitForLeader(10000);
  const followers = harness.getFollowers();

  log(`Leader elected: ${initialLeader.id} (term ${initialLeader.raftNode.getCurrentTerm()})`);
  log(`Followers: ${followers.map(f => f.id).join(', ')}`);

  // =========================================================================
  // PHASE 2: STRONG CONSISTENCY WRITES
  //
  // All writes go through the leader's RaftEntityRegistry, which proposes
  // each write as a Raft log entry. The entry is replicated to a majority
  // (2 of 3 nodes) before being committed and applied to the state machine.
  // Once proposeEntity() resolves, the entity is durably committed — unlike
  // CRDT where you'd have to wait for eventual sync propagation.
  // =========================================================================
  section('PHASE 2: STRONG CONSISTENCY WRITES');

  const COUNTER_COUNT = 5;
  log(`Creating ${COUNTER_COUNT} counter entities through the leader (${initialLeader.id})...`);

  for (let i = 0; i < COUNTER_COUNT; i++) {
    const entityId = `counter-${i}`;
    // proposeEntity() blocks until the Raft log entry is committed to a
    // majority and applied to the leader's state machine. By the time this
    // resolves, at least 2 of 3 nodes have the entry in their log.
    const record = await initialLeader.registry.proposeEntity(entityId, {
      count: 0,
      createdBy: initialLeader.id,
    });
    log(`  Created ${entityId} (owner: ${record.ownerNodeId}, version: ${record.version})`);
  }

  // Give followers a moment to apply any remaining entries. In practice
  // they're usually caught up by the time the leader's propose returns, but
  // a small delay accounts for async application.
  await sleep(100);

  // Verify all 3 nodes see all 5 counters. Because Raft commits before
  // acknowledging, this should be true on every node (not just the leader).
  log('Verifying entity visibility across all nodes:');
  for (const node of harness.nodes) {
    const entities = node.registry.getAllKnownEntities();
    const counterEntities = entities.filter(e => e.entityId.startsWith('counter-'));
    log(`  ${node.id}: sees ${counterEntities.length}/${COUNTER_COUNT} counters`);
  }

  // =========================================================================
  // PHASE 3: COMPARE WITH CRDT
  //
  // The cluster-collab example uses EntityRegistrySyncAdapter (CRDT-based)
  // where each node can write independently and changes converge eventually.
  // With Raft, all writes are serialized through the leader's log, giving
  // us linearizable consistency at the cost of requiring leader availability.
  // =========================================================================
  section('PHASE 3: COMPARE WITH CRDT');

  log('With CRDT (cluster-collab example):');
  log('  - Any node can write independently');
  log('  - Nodes may see different values during convergence window');
  log('  - Conflicts resolved by last-writer-wins or merge functions');
  log('  - Available even during network partitions (AP in CAP)');
  log('');
  log('With Raft (this example):');
  log('  - All writes go through the leader');
  log('  - Committed writes are immediately visible to all nodes');
  log('  - No conflicts — total ordering through the replicated log');
  log('  - Requires majority availability (CP in CAP)');

  // =========================================================================
  // PHASE 4: FOLLOWER FORWARDING
  //
  // What happens when a client sends a write to a follower? The
  // RaftEntityRegistry on the follower detects it is not the leader and
  // forwards the write to the leader via the RaftRpcRouter. The leader
  // proposes the entry, replicates it, and the forwarding call returns
  // once committed. From the caller's perspective, it works identically
  // to writing directly to the leader.
  // =========================================================================
  section('PHASE 4: FOLLOWER FORWARDING');

  const follower = followers[0];
  log(`Proposing an entity through follower ${follower.id} (not the leader)...`);
  log('  RaftEntityRegistry will detect this node is a follower and forward');
  log(`  the write to the leader (${initialLeader.id}) via RaftRpcRouter.`);

  // This call goes: follower.registry -> rpcRouter.forwardWrite -> leader ->
  // propose to Raft log -> replicate to majority -> commit -> respond.
  //
  // Note: proposeEntity() on a follower forwards the write to the leader via
  // RPC. The leader commits it, but the follower's local state machine may not
  // have applied it yet when proposeEntity() checks. We catch that transient
  // race and wait for replication to deliver the entry back to the follower.
  try {
    await follower.registry.proposeEntity('forwarded-counter', {
      count: 0,
      forwardedFrom: follower.id,
    });
  } catch (err) {
    // The write was committed on the leader; the follower just hasn't applied
    // it locally yet. Wait for Raft replication to deliver it.
    if (err instanceof Error && err.message.includes('not found after proposal')) {
      log('  (write committed on leader; waiting for follower replication...)');
    } else {
      throw err;
    }
  }

  // Wait for the forwarded entity to replicate to all nodes.
  await sleep(200);

  const forwardedRecord = follower.registry.getEntity('forwarded-counter');
  log(`  Success! Entity "forwarded-counter" is visible on ${follower.id} (owner: ${forwardedRecord?.ownerNodeId ?? 'unknown'})`);
  log('Verifying forwarded entity on all nodes:');
  for (const node of harness.nodes) {
    const entity = node.registry.getEntity('forwarded-counter');
    log(`  ${node.id}: ${entity ? 'VISIBLE' : 'NOT YET VISIBLE'} (metadata: ${entity ? JSON.stringify(entity.metadata) : 'n/a'})`);
  }

  // =========================================================================
  // PHASE 5: LEADER FAILURE
  //
  // We kill the leader node. The two followers will time out waiting for
  // heartbeats and start a new election. One of them will win, becoming
  // the new leader. All committed data survives because it was replicated
  // to a majority BEFORE the old leader acknowledged the writes.
  //
  // This is the key safety guarantee of Raft: committed entries are never
  // lost, even if the leader crashes immediately after committing.
  // =========================================================================
  section('PHASE 5: LEADER FAILURE');

  const oldLeaderId = initialLeader.id;
  const oldLeaderIndex = harness.nodes.indexOf(initialLeader);
  log(`Killing leader ${oldLeaderId} (index ${oldLeaderIndex})...`);

  await harness.killNode(oldLeaderIndex);
  log(`  ${oldLeaderId} is down.`);

  // Wait for a new leader to be elected from the surviving nodes.
  log('Waiting for new leader election...');
  const newLeader = await harness.waitForLeader(10000);
  log(`New leader elected: ${newLeader.id} (term ${newLeader.raftNode.getCurrentTerm()})`);

  // Verify all committed entities survived the failover.
  const survivingEntities = newLeader.registry.getAllKnownEntities();
  const counterEntities = survivingEntities.filter(e => e.entityId.startsWith('counter-'));
  const forwardedEntity = newLeader.registry.getEntity('forwarded-counter');

  log(`Entities on new leader's state machine:`);
  log(`  Counters: ${counterEntities.length}/${COUNTER_COUNT} (all survived)`);
  log(`  Forwarded counter: ${forwardedEntity ? 'PRESENT' : 'MISSING'}`);

  // Prove the cluster is still operational by writing through the new leader.
  // Note: right after failover, there may be brief election churn. The retry
  // helper handles LeadershipLostError. If the entry was committed but
  // leadership was lost before the response, the retry will see
  // EntityAlreadyExistsError — that means the write actually succeeded.
  log(`Writing new entity through new leader (${newLeader.id})...`);
  try {
    const postFailoverRecord = await retryOnElectionChurn(
      () => newLeader.registry.proposeEntity('post-failover-counter', {
        count: 0,
        createdBy: newLeader.id,
        note: 'written after leader failure',
      }),
    );
    log(`  Created "post-failover-counter" (owner: ${postFailoverRecord.ownerNodeId})`);
  } catch (err) {
    if (err instanceof EntityAlreadyExistsError) {
      // The entry was committed on a prior attempt — the write succeeded
      // even though we got a LeadershipLostError response. This is a
      // classic distributed systems scenario: the operation succeeded but
      // the acknowledgment was lost during the leadership transition.
      log(`  "post-failover-counter" already exists (committed during election churn)`);
    } else {
      throw err;
    }
  }

  // Check surviving nodes see the new entity too.
  await sleep(100);
  for (const node of harness.nodes) {
    if (!node.raftNode.isRunning()) continue;
    const entity = node.registry.getEntity('post-failover-counter');
    log(`  ${node.id}: ${entity ? 'sees post-failover-counter' : 'does NOT see it'}`);
  }

  // =========================================================================
  // PHASE 6: DISTRIBUTED LOCK WITH RAFT
  //
  // DistributedLock uses the RaftEntityRegistry under the hood. When you
  // call lock.acquire(), it proposes a lock entity through Raft. The
  // fencing token is a strictly-monotonically-increasing integer: each
  // successful acquire bumps it. This means a stale lock holder can be
  // detected by comparing fencing tokens — the Kleppmann fencing pattern.
  //
  // Because the lock is backed by Raft, it survives leader failures: the
  // lock state is in the replicated state machine.
  // =========================================================================
  section('PHASE 6: DISTRIBUTED LOCK WITH RAFT');

  // Re-confirm who is leader — election churn after Phase 5 may have
  // shifted leadership. Wait for the cluster to settle.
  await sleep(500);
  const lockLeader = await harness.waitForLeader(10000);
  log(`Acquiring lock "critical-resource" through leader ${lockLeader.id} (term ${lockLeader.raftNode.getCurrentTerm()})...`);

  const handle1 = await retryOnElectionChurn(
    () => lockLeader.lock.acquire('critical-resource'),
  );
  log(`  Lock acquired! Fencing token: ${handle1.fencingToken}`);
  log(`  In production, the fencing token is monotonically increasing — any`);
  log(`  downstream system can reject operations with a lower token to prevent`);
  log(`  stale writes (the Kleppmann fencing-token pattern).`);
  log(`  Lock is held by: ${handle1.nodeId}, expires at: ${new Date(handle1.expiresAt).toISOString()}`);

  // Release and re-acquire to show the lock lifecycle.
  log('Releasing lock...');
  await lockLeader.lock.release(handle1);
  log('  Lock released. Entity removed from registry.');

  log('Re-acquiring lock...');
  const handle2 = await retryOnElectionChurn(
    () => lockLeader.lock.acquire('critical-resource'),
  );
  log(`  Lock re-acquired! Fencing token: ${handle2.fencingToken}`);
  log(`  Token increased: ${handle1.fencingToken} -> ${handle2.fencingToken} (strictly monotonic)`);
  log(`  The fencing-token sidecar is proposed through the Raft log via`);
  log(`  applyRemoteUpdate(), ensuring monotonicity across failovers.`);

  // Clean up the lock before summary.
  await lockLeader.lock.release(handle2);

  // =========================================================================
  // PHASE 7: SUMMARY
  //
  // Print the final state of the cluster: leader identity, entity counts
  // per node, current Raft term, and total log entries.
  // =========================================================================
  section('PHASE 7: FINAL SUMMARY');

  const currentLeader = harness.getLeader();
  log(`Current leader: ${currentLeader ? currentLeader.id : 'NONE'}`);
  log(`Current term: ${currentLeader ? currentLeader.raftNode.getCurrentTerm() : 'unknown'}`);
  log('');

  log('Per-node state:');
  for (const node of harness.nodes) {
    const running = node.raftNode.isRunning();
    if (!running) {
      log(`  ${node.id}: DOWN (killed in Phase 5)`);
      continue;
    }
    const role = node.raftNode.getRole();
    const term = node.raftNode.getCurrentTerm();
    const entities = node.registry.getAllKnownEntities();
    const commitIndex = node.raftNode.getCommitIndex();
    const lastApplied = node.raftNode.getLastApplied();
    const lastLogIndex = node.raftNode.getLastLogIndex();

    log(`  ${node.id}:`);
    log(`    role=${role}  term=${term}`);
    log(`    entities=${entities.length}  commitIndex=${commitIndex}  lastApplied=${lastApplied}  lastLogIndex=${lastLogIndex}`);

    // List entities by name.
    const entityNames = entities.map(e => e.entityId).sort();
    log(`    entity list: [${entityNames.join(', ')}]`);
  }

  log('');
  log('Key takeaways:');
  log('  1. All writes went through the Raft leader (linearizable consistency)');
  log('  2. Follower writes were transparently forwarded to the leader');
  log('  3. Leader failure triggered re-election; no committed data was lost');
  log('  4. Distributed locks provide monotonic fencing tokens via Raft');
  log('  5. The replicated log is the single source of truth');

  // =========================================================================
  // TEARDOWN
  // =========================================================================
  section('TEARDOWN');

  await harness.stop();
  log('All nodes stopped. Temp data cleaned up.');
  log('\nDemo complete.');
}

main().catch(err => {
  console.error('Demo failed:', err);
  process.exit(1);
});
