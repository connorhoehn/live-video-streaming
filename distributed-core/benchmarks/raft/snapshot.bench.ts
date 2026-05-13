/**
 * benchmarks/raft/snapshot.bench.ts
 *
 * Benchmarks for Raft snapshot creation and log compaction:
 *   1. Write throughput WITHOUT snapshots (threshold=1 000 000, effectively off)
 *   2. Write throughput WITH frequent snapshots (threshold=20)
 *   3. Snapshot creation time: how long from write #50 until first snapshot exists
 *   4. Follower catch-up via InstallSnapshot: latency from restart to full state
 *
 * Run directly:
 *   npx ts-node benchmarks/raft/snapshot.bench.ts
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
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  console.log('\n=== Raft Snapshot Benchmarks ===');
  console.log('');
  console.log(
    `${'Benchmark'.padEnd(55)} ${'Throughput'.padStart(8)}         p50    p90    p99`,
  );
  console.log('─'.repeat(90));

  // -------------------------------------------------------------------------
  // 1. Write throughput WITHOUT snapshots (snapshotThreshold=1 000 000)
  // -------------------------------------------------------------------------
  {
    const harnessNoSnap = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
      raftConfig: { snapshotThreshold: 1_000_000 }, // effectively disabled
    });
    await harnessNoSnap.start();
    const leader = await harnessNoSnap.waitForLeader(15_000);

    let counter = 0;
    await raftBench(
      'Write throughput without snapshots (threshold=1M)',
      async () => {
        const id = `no-snap-${counter++}`;
        await leader.registry.proposeEntity(id, { v: counter });
      },
      200,
    );

    await harnessNoSnap.stop();
  }

  // -------------------------------------------------------------------------
  // 2. Write throughput WITH frequent snapshots (snapshotThreshold=20)
  // -------------------------------------------------------------------------
  {
    const harnessFreqSnap = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
      raftConfig: { snapshotThreshold: 20 }, // snapshot every 20 log entries
    });
    await harnessFreqSnap.start();
    const leader = await harnessFreqSnap.waitForLeader(15_000);

    let counter = 0;
    await raftBench(
      'Write throughput with frequent snapshots (threshold=20)',
      async () => {
        const id = `freq-snap-${counter++}`;
        await leader.registry.proposeEntity(id, { v: counter });
      },
      200,
    );

    await harnessFreqSnap.stop();
  }

  // -------------------------------------------------------------------------
  // 3. Snapshot creation time: wall time from write #50 until snapshot exists
  // -------------------------------------------------------------------------
  {
    const harnessSnap = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
      raftConfig: { snapshotThreshold: 20 },
    });
    await harnessSnap.start();
    const leader = await harnessSnap.waitForLeader(15_000);

    // Pre-write 50 entities to push appliedIndex well past the threshold.
    // The snapshot manager polls shouldTakeSnapshot() after each applied entry.
    for (let i = 0; i < 50; i++) {
      await leader.registry.proposeEntity(`snap-time-${i}`, { i });
    }

    // Measure wall time until the leader's snapshotManager has a snapshot.
    const snapStart = Date.now();
    const SNAP_TIMEOUT_MS = 10_000;
    let snapFound = false;
    while (Date.now() - snapStart < SNAP_TIMEOUT_MS) {
      const snap = await harnessSnap.nodes[0].snapshotManager.loadLatest();
      if (snap !== null) {
        snapFound = true;
        break;
      }
      await sleep(10);
    }
    const snapLatencyMs = Date.now() - snapStart;

    if (snapFound) {
      console.log(
        `${'Snapshot creation time (50 entities → first snapshot)'.padEnd(55)} ` +
        `${'N/A'.padStart(8)}        wall=${snapLatencyMs}ms`,
      );
    } else {
      console.log(
        `${'Snapshot creation time (50 entities → first snapshot)'.padEnd(55)} ` +
        `TIMEOUT after ${SNAP_TIMEOUT_MS}ms`,
      );
    }

    await harnessSnap.stop();
  }

  // -------------------------------------------------------------------------
  // 4. Follower catch-up via InstallSnapshot
  //    3-node cluster, snapshotThreshold=20.
  //    Write 30 entities → creates a snapshot. Kill follower index 1.
  //    Write 25 more → leader is now far ahead of the killed follower.
  //    Measure time from restartNode() until follower state machine has
  //    all 55 entities (catches up via InstallSnapshot RPC).
  // -------------------------------------------------------------------------
  {
    const harnessInstall = new RaftClusterHarness(3, {
      electionTimeoutMinMs: 50,
      electionTimeoutMaxMs: 100,
      heartbeatIntervalMs: 15,
      raftConfig: { snapshotThreshold: 20 },
    });
    await harnessInstall.start();
    const leader = await harnessInstall.waitForLeader(15_000);

    // Write 30 entities — crosses the snapshot threshold at least once.
    for (let i = 0; i < 30; i++) {
      await leader.registry.proposeEntity(`install-${i}`, { i });
    }

    // Find a follower index to kill.
    const followerIndex = harnessInstall.nodes.findIndex(
      (n) => !n.raftNode.isLeader(),
    );

    // Kill the follower.
    await harnessInstall.killNode(followerIndex);

    // Write 25 more entities while follower is down.
    for (let i = 30; i < 55; i++) {
      await leader.registry.proposeEntity(`install-${i}`, { i });
    }

    // Restart the follower and measure catch-up time.
    const catchupStart = Date.now();
    await harnessInstall.restartNode(followerIndex);

    const CATCHUP_TIMEOUT_MS = 15_000;
    let caughtUp = false;
    while (Date.now() - catchupStart < CATCHUP_TIMEOUT_MS) {
      const entity = harnessInstall.nodes[followerIndex].raftNode
        .getStateMachine()
        .getEntity('install-54');
      if (entity !== null) {
        caughtUp = true;
        break;
      }
      await sleep(20);
    }
    const catchupMs = Date.now() - catchupStart;

    if (caughtUp) {
      console.log(
        `${'Follower catchup via InstallSnapshot (55 entities)'.padEnd(55)} ` +
        `${'N/A'.padStart(8)}        wall=${catchupMs}ms`,
      );
    } else {
      console.log(
        `${'Follower catchup via InstallSnapshot (55 entities)'.padEnd(55)} ` +
        `TIMEOUT after ${CATCHUP_TIMEOUT_MS}ms`,
      );
    }

    await harnessInstall.stop();
  }

  console.log('');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
