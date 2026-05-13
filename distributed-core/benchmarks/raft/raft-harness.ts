/**
 * benchmarks/raft/raft-harness.ts
 *
 * Lightweight async benchmark harness designed for Raft operations.
 *
 * Unlike the sync harness (benchmarks/harness.ts), this one:
 *  - Uses millisecond-resolution timing (Raft ops are 1-100ms, not µs)
 *  - Runs far fewer iterations (100-200 vs 100K) since each op involves
 *    a full Raft consensus round-trip
 *  - Supports a configurable per-op timeout
 */

export interface RaftBenchResult {
  name: string;
  iterations: number;
  durationMs: number;
  opsPerSec: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
  errors: number;
}

export interface RaftBenchOpts {
  /** Number of measured iterations (default: 200). */
  iterations?: number;
  /** Number of warmup iterations run before measurement (default: 10). */
  warmup?: number;
  /** Per-operation timeout in ms — unused by the harness itself but available
   *  to callers who want to enforce a deadline inside the `op` closure. */
  timeoutMs?: number;
}

/**
 * Run an async benchmark.
 *
 * @param name  Display name for the result row.
 * @param op    Async operation under test. Errors are caught and counted.
 * @param opts  Iteration / warmup overrides.
 */
export async function raftBench(
  name: string,
  op: () => Promise<void>,
  opts: RaftBenchOpts = {},
): Promise<RaftBenchResult> {
  const n = opts.iterations ?? 200;
  const warmup = opts.warmup ?? 10;
  let errors = 0;

  // --- warmup ---
  for (let i = 0; i < warmup; i++) {
    try { await op(); } catch { /* ignore warmup errors */ }
  }

  // --- measurement ---
  const latencies: number[] = [];
  const t0 = Date.now();

  for (let i = 0; i < n; i++) {
    const start = Date.now();
    try {
      await op();
    } catch {
      errors++;
    }
    latencies.push(Date.now() - start);
  }

  const durationMs = Date.now() - t0;

  const sorted = [...latencies].sort((a, b) => a - b);
  const p = (pct: number): number =>
    sorted[Math.max(0, Math.ceil((pct / 100) * n) - 1)];

  return {
    name,
    iterations: n,
    durationMs,
    opsPerSec: Math.round(n / (durationMs / 1000)),
    p50Ms: p(50),
    p90Ms: p(90),
    p99Ms: p(99),
    errors,
  };
}

/**
 * Print a single RaftBenchResult as a formatted line.
 */
export function printRaftResult(r: RaftBenchResult): void {
  console.log(
    `${r.name.padEnd(45)} ${String(r.opsPerSec).padStart(8)} ops/s  ` +
    `p50=${r.p50Ms}ms  p90=${r.p90Ms}ms  p99=${r.p99Ms}ms  errors=${r.errors}`,
  );
}
