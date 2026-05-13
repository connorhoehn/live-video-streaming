/**
 * benchmarks/raft/reads.bench.ts
 *
 * Benchmarks for Raft read-path performance:
 *   1. Local read from leader state machine (sync, no consensus)
 *   2. Linearizable read via ReadIndex protocol (leader, one heartbeat RTT)
 *   3. Stale read from follower state machine (sync, eventually consistent)
 *   4. Parallel read throughput: 100 keys in one Promise.all()
 *
 * Note: RaftEntityRegistry.getEntity() is a synchronous local state-machine
 * read with no consensus overhead. Linearizable reads are performed by calling
 * raftNode.readIndex() (forces a heartbeat round-trip to confirm leadership)
 * followed by a local state-machine read — this is the ReadIndex protocol.
 * There is no getEntityLinearizable() method on RaftEntityRegistry; callers
 * compose the two steps themselves.
 *
 * Run directly:
 *   npx ts-node benchmarks/raft/reads.bench.ts
 */

import { RaftClusterHarness } from '../../test/harnesses/raft-cluster-harness';

// ---------------------------------------------------------------------------
// Inline async benchmark harness
// ---------------------------------------------------------------------------

async function raftBench(
  name: string,
  op: () => Promise<void>,
  n = 200,
): Promise<void> {
  const latencies: number[] = [];

  // Warmup
  for (let i = 0; i < 10; i++) {
    try { await op(); } catch {}
  }

  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const s = Date.now();
    try { await op(); } catch {}
    latencies.push(Date.now() - s);
  }
  const ms = Date.now() - t0;

  const sorted = [...latencies].sort((a, b) => a - b);
  const p = (pct: number): number =>
    sorted[Math.max(0, Math.ceil((pct / 100) * n) - 1)];

  const ops = Math.round(n / (ms / 1000));
  console.log(
    `${name.padEnd(55)} ${String(ops).padStart(8)} ops/s  ` +
    `p50=${p(50)}ms p90=${p(90)}ms p99=${p(99)}ms`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  console.log('\n=== Raft Read Benchmarks ===');

  const harness = new RaftClusterHarness(3, {
    electionTimeoutMinMs: 50,
    electionTimeoutMaxMs: 100,
    heartbeatIntervalMs: 15,
  });

  await harness.start();
  const leader = await harness.waitForLeader(15_000);

  // Pre-populate 100 entities through the leader.
  for (let i = 0; i < 100; i++) {
    await leader.registry.proposeEntity(`bench-key-${i}`, { value: i });
  }

  // Wait for replication to all nodes before benchmarking follower reads.
  for (let node = 0; node < 3; node++) {
    await harness.waitForEntity(node, 'bench-key-99', 10_000);
  }

  console.log('');
  console.log(
    `${'Benchmark'.padEnd(55)} ${'Throughput'.padStart(8)}         p50    p90    p99`,
  );
  console.log('─'.repeat(90));

  // 1. Local read from leader state machine (synchronous, no consensus).
  await raftBench(
    'Raft local read (state machine) [leader]',
    async () => {
      leader.registry.getEntity('bench-key-42');
    },
    200,
  );

  // 2. Linearizable read via ReadIndex protocol.
  //    readIndex() sends a heartbeat round-trip to confirm leadership, then
  //    the state machine at >= that index is safe to read locally.
  await raftBench(
    'Raft linearizable read (ReadIndex + local SM)',
    async () => {
      await leader.raftNode.readIndex();
      leader.registry.getEntity('bench-key-42');
    },
    200,
  );

  // 3. Stale read from a follower's state machine (synchronous, eventually consistent).
  const follower = harness.nodes.find((n) => !n.raftNode.isLeader())!;
  await raftBench(
    'Raft stale read (state machine) [follower]',
    async () => {
      follower.registry.getEntity('bench-key-42');
    },
    200,
  );

  // 4. Parallel read throughput: 100 keys read in a single Promise.all().
  //    This exercises read concurrency from the leader's state machine.
  await raftBench(
    'Raft parallel read: 100 keys (Promise.all)',
    async () => {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          Promise.resolve(leader.registry.getEntity(`bench-key-${i}`)),
        ),
      );
    },
    50,
  );

  console.log('');
  await harness.stop();
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
