/**
 * benchmarks/raft/election.bench.ts
 *
 * Benchmarks for Raft leader election latency.
 *
 * Since each election is a distinct cluster event (not a repeatable op on a
 * steady-state cluster), we measure election latency by cycling through rounds
 * of: kill current leader → measure time until a new leader is elected →
 * restart the killed node → wait for consensus.
 *
 * Run directly:
 *   npx ts-node benchmarks/raft/election.bench.ts
 */

import { RaftClusterHarness } from '../../test/harnesses/raft-cluster-harness';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ElectionStats {
  p50: number;
  p90: number;
  p99: number;
  avg: number;
}

// ---------------------------------------------------------------------------
// Core measurement function
// ---------------------------------------------------------------------------

/**
 * Spin up an N-node cluster and run `rounds` kill-and-re-elect cycles,
 * recording the time from leader kill to new leader elected.
 */
async function measureElectionLatency(
  nodeCount: number,
  rounds: number,
): Promise<ElectionStats> {
  const harness = new RaftClusterHarness(nodeCount, {
    electionTimeoutMinMs: 50,
    electionTimeoutMaxMs: 100,
    heartbeatIntervalMs: 15,
  });
  await harness.start();

  const latencies: number[] = [];

  try {
    for (let i = 0; i < rounds; i++) {
      // Find the current leader (wait up to 5s for one to exist).
      const leader = await harness.waitForLeader(5000);
      const leaderIdx = harness.nodes.indexOf(leader);

      // Kill the leader — this forces a new election.
      await harness.killNode(leaderIdx);

      const start = Date.now();
      // Wait for a different node to win the election.
      await harness.waitForLeader(5000);
      latencies.push(Date.now() - start);

      // Bring the killed node back and let the cluster stabilise before the
      // next round so we always start from a clean, agreed-upon state.
      await harness.restartNode(leaderIdx);
      await harness.waitForConsensus(3000);
    }
  } finally {
    await harness.stop();
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const p = (pct: number): number =>
    sorted[Math.max(0, Math.ceil((pct / 100) * rounds) - 1)];

  return {
    p50: p(50),
    p90: p(90),
    p99: p(99),
    avg: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  console.log('\n=== Raft Election Latency Benchmarks ===');
  console.log(
    'Methodology: kill current leader, measure time until new leader elected.',
  );
  console.log('');

  const configs: Array<{ nodeCount: number; rounds: number }> = [
    { nodeCount: 3, rounds: 20 },
    { nodeCount: 5, rounds: 20 },
  ];

  const rows: Array<{
    label: string;
    rounds: number;
    stats: ElectionStats;
  }> = [];

  for (const { nodeCount, rounds } of configs) {
    process.stdout.write(
      `  Running ${nodeCount}-node election latency (${rounds} rounds)...`,
    );
    const stats = await measureElectionLatency(nodeCount, rounds);
    process.stdout.write(' done\n');
    rows.push({ label: `${nodeCount}-node`, rounds, stats });
  }

  // --- print results table ---
  const HDR_CLUSTER = 'Cluster';
  const HDR_ROUNDS  = 'Rounds';
  const HDR_AVG     = 'avg';
  const HDR_P50     = 'p50';
  const HDR_P90     = 'p90';
  const HDR_P99     = 'p99';

  console.log('');
  console.log('Election Latency');
  console.log('─'.repeat(57));
  console.log(
    `${HDR_CLUSTER.padEnd(12)}${HDR_ROUNDS.padStart(8)}` +
    `${HDR_AVG.padStart(9)}${HDR_P50.padStart(9)}` +
    `${HDR_P90.padStart(9)}${HDR_P99.padStart(9)}`,
  );
  for (const { label, rounds, stats } of rows) {
    console.log(
      `${label.padEnd(12)}${String(rounds).padStart(8)}` +
      `${(stats.avg + 'ms').padStart(9)}` +
      `${(stats.p50 + 'ms').padStart(9)}` +
      `${(stats.p90 + 'ms').padStart(9)}` +
      `${(stats.p99 + 'ms').padStart(9)}`,
    );
  }
  console.log('');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { main as runRaftElection };
