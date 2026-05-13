/**
 * benchmarks/raft/throughput.bench.ts
 *
 * Benchmarks for Raft write throughput across cluster sizes and concurrency
 * levels.  Each "write" is a full Raft consensus round-trip (propose →
 * majority ACK → apply → respond).
 *
 * Run directly:
 *   npx ts-node benchmarks/raft/throughput.bench.ts
 */

import { RaftClusterHarness } from '../../test/harnesses/raft-cluster-harness';
import { raftBench, printRaftResult, RaftBenchResult } from './raft-harness';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Unique key counter shared across closures within a bench run. */
let keyCounter = 0;

function nextKey(): string {
  return `bench-entity-${++keyCounter}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const results: RaftBenchResult[] = [];

  console.log('\n=== Raft Throughput Benchmarks ===');
  console.log(
    'name'.padEnd(45) +
    'ops/s'.padStart(13) +
    '  p50      p90      p99      errors',
  );
  console.log('─'.repeat(90));

  // -------------------------------------------------------------------------
  // 1. 3-node cluster: sequential writes
  // -------------------------------------------------------------------------
  {
    const harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
    });
    await harness.start();
    const leader = await harness.waitForLeader(5000);

    try {
      const r = await raftBench(
        'Raft sequential write (3-node)',
        async () => {
          await leader.registry.proposeEntity(nextKey(), { bench: true });
        },
        { iterations: 100, warmup: 5 },
      );
      results.push(r);
      printRaftResult(r);
    } finally {
      await harness.stop();
    }
  }

  // -------------------------------------------------------------------------
  // 2. 3-node cluster: concurrent ×5 writes per iteration
  // -------------------------------------------------------------------------
  {
    const harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
    });
    await harness.start();
    const leader = await harness.waitForLeader(5000);

    try {
      const r = await raftBench(
        'Raft concurrent write x5 (3-node)',
        async () => {
          await Promise.all(
            Array.from({ length: 5 }, () =>
              leader.registry.proposeEntity(nextKey(), { bench: true }),
            ),
          );
        },
        { iterations: 100, warmup: 5 },
      );
      results.push(r);
      printRaftResult(r);
    } finally {
      await harness.stop();
    }
  }

  // -------------------------------------------------------------------------
  // 3. 3-node cluster: concurrent ×10 writes per iteration
  // -------------------------------------------------------------------------
  {
    const harness = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
    });
    await harness.start();
    const leader = await harness.waitForLeader(5000);

    try {
      const r = await raftBench(
        'Raft concurrent write x10 (3-node)',
        async () => {
          await Promise.all(
            Array.from({ length: 10 }, () =>
              leader.registry.proposeEntity(nextKey(), { bench: true }),
            ),
          );
        },
        { iterations: 100, warmup: 5 },
      );
      results.push(r);
      printRaftResult(r);
    } finally {
      await harness.stop();
    }
  }

  // -------------------------------------------------------------------------
  // 4. 5-node cluster: sequential writes
  // -------------------------------------------------------------------------
  {
    const harness = new RaftClusterHarness(5, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
    });
    await harness.start();
    const leader = await harness.waitForLeader(5000);

    try {
      const r = await raftBench(
        'Raft sequential write (5-node)',
        async () => {
          await leader.registry.proposeEntity(nextKey(), { bench: true });
        },
        { iterations: 100, warmup: 5 },
      );
      results.push(r);
      printRaftResult(r);
    } finally {
      await harness.stop();
    }
  }

  console.log('─'.repeat(90));
  console.log('');
  console.log(
    'Note: Raft writes include consensus round-trip (majority ACK).',
  );
  console.log(
    'Throughput is limited by heartbeat interval and network latency.',
  );
  console.log('');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export { main as runRaftThroughput };
