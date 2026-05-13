/**
 * Drives a `CompactionPolicy` on a cadence; the consumer's storage
 * supplies `readState` (current segment metadata) and `execute` (perform
 * a compaction task). The scheduler does NOT touch storage directly.
 *
 * Design notes (per phase brief):
 *  - On each `intervalMs` tick:
 *      1. `state = readState()`
 *      2. `tasks = policy.plan(state)`
 *      3. For each task in priority order, `await execute(task)`.
 *  - Tasks run serially. Compaction is bandwidth-bound; serializing
 *    simplifies consumer code.
 *  - On `execute` rejection: log via metric (`lsm.compactions.errors`)
 *    and continue to the next task. Errors do NOT propagate from `tick`.
 *  - `start()` is idempotent. The first tick fires after `intervalMs`.
 *  - `stop()` is idempotent and awaits any in-flight `execute` plus the
 *    remainder of the current tick (so consumers can rely on a
 *    "no callback fires after stop resolves" contract).
 *
 * Metrics are surfaced via the optional `metrics` hook (any sink that
 * implements `inc` / `observe`). This keeps the scheduler decoupled
 * from the project's monitoring stack.
 */

import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
} from './CompactionPolicy';

export interface CompactionMetricsSink {
  /** Counter increment. `labels` is opaque to the scheduler. */
  inc(name: string, labels?: Readonly<Record<string, string | number>>): void;
  /** Histogram observation in milliseconds. */
  observe(
    name: string,
    valueMs: number,
    labels?: Readonly<Record<string, string | number>>,
  ): void;
}

export interface CompactionSchedulerOptions {
  readonly policy: CompactionPolicy;
  /** Read current segment state (consumer's storage exposes this). */
  readonly readState: () => CompactionState;
  /** Execute a compaction task (consumer's storage does the work). */
  readonly execute: (task: CompactionTask) => Promise<void>;
  /** Tick interval in milliseconds. Must be > 0. */
  readonly intervalMs: number;
  /** Optional metrics sink. */
  readonly metrics?: CompactionMetricsSink;
  /**
   * Optional error logger; called when `execute` rejects. The scheduler
   * always continues to the next task regardless. Defaults to no-op.
   */
  readonly onExecuteError?: (err: unknown, task: CompactionTask) => void;
}

const METRIC_TOTAL = 'lsm.compactions.total';
const METRIC_ERRORS = 'lsm.compactions.errors';
const METRIC_DURATION = 'lsm.compaction.duration';

export class CompactionScheduler {
  private readonly policy: CompactionPolicy;
  private readonly readState: () => CompactionState;
  private readonly execute: (task: CompactionTask) => Promise<void>;
  private readonly intervalMs: number;
  private readonly metrics?: CompactionMetricsSink;
  private readonly onExecuteError?: (
    err: unknown,
    task: CompactionTask,
  ) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopping = false;
  private currentTick: Promise<void> | null = null;

  constructor(opts: CompactionSchedulerOptions) {
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new RangeError(
        `intervalMs must be a positive finite number (got ${opts.intervalMs})`,
      );
    }
    this.policy = opts.policy;
    this.readState = opts.readState;
    this.execute = opts.execute;
    this.intervalMs = opts.intervalMs;
    this.metrics = opts.metrics;
    this.onExecuteError = opts.onExecuteError;
  }

  /** Idempotent. First tick fires after `intervalMs`. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.scheduleNextTick();
  }

  /**
   * Idempotent. Cancels the next scheduled tick and awaits any in-flight
   * tick (which awaits its in-flight `execute`).
   */
  async stop(): Promise<void> {
    if (!this.running && !this.currentTick) return;
    this.stopping = true;
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.currentTick) {
      try {
        await this.currentTick;
      } catch {
        // tick swallows execute errors; nothing to surface here.
      }
    }
  }

  private scheduleNextTick(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const tick = this.runTick().finally(() => {
        if (this.currentTick === tick) {
          this.currentTick = null;
        }
        if (this.running && !this.stopping) {
          this.scheduleNextTick();
        }
      });
      this.currentTick = tick;
    }, this.intervalMs);
    // Don't keep the event loop alive solely for compaction polling.
    if (
      this.timer !== null &&
      typeof (this.timer as { unref?: () => void }).unref === 'function'
    ) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  private async runTick(): Promise<void> {
    const state = this.readState();
    const tasks = this.policy.plan(state);
    for (const task of tasks) {
      if (this.stopping) {
        // Honor stop request between tasks. The current task (if any)
        // has already completed by the time we reach this check.
        return;
      }
      const labels = { outputLevel: task.outputLevel };
      const start = nowMs();
      try {
        await this.execute(task);
        this.metrics?.inc(METRIC_TOTAL, labels);
      } catch (err: unknown) {
        this.metrics?.inc(METRIC_ERRORS, labels);
        if (this.onExecuteError) {
          try {
            this.onExecuteError(err, task);
          } catch {
            // Logger faults must never destabilize the scheduler.
          }
        }
        // Continue to the next task per spec.
      } finally {
        this.metrics?.observe(METRIC_DURATION, nowMs() - start, labels);
      }
    }
  }
}

function nowMs(): number {
  // Prefer hi-res clock when available; fall back to Date.now() in
  // environments without `performance` (older Node, some test mocks).
  const perf = (globalThis as { performance?: { now(): number } }).performance;
  if (perf && typeof perf.now === 'function') return perf.now();
  return Date.now();
}
