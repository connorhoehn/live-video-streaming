/**
 * Delayed-delivery sweeper (T4 / library-expansion-3).
 *
 * Mirrors the v0.9 U1 `TTLSweeper` pattern: drives `DelayedStore.popDue`
 * on an interval and hands each due envelope to a consumer-supplied
 * `onPromote` callback. Whether the callback re-enqueues the envelope
 * into a ready queue, hands it to a stream subscriber, or proposes a
 * Raft state-machine command is the consumer's call.
 *
 * Behavior rules (matching `TTLSweeper`):
 *   - `start()` and `stop()` are idempotent.
 *   - Single in-flight sweep: a tick that fires while a sweep is running
 *     is a no-op.
 *   - `batchSize` caps work per tick (default 1000) so a large backlog
 *     can't pause the event loop. Remaining entries pick up next tick.
 *   - Errors from `onPromote` do NOT propagate from `sweep()` / the tick
 *     — they go through `onPromoteError` (if supplied). The envelope is
 *     re-inserted into the store so a future tick retries.
 *   - Timer is `unref`'d so a quiescent sweeper doesn't keep the event
 *     loop alive solely for delayed-promotion polling.
 */

import type { Envelope } from '../envelope/Envelope';
import type { DelayedStore } from './DelayedStore';

export interface DelayedSweepResult {
  readonly promoted: number;
  readonly durationMs: number;
}

export interface DelayedSweeperOptions<T> {
  /** Backing delayed store. */
  readonly store: DelayedStore<T>;
  /**
   * Promotion callback. Called once per due envelope. May return a
   * Promise; the sweeper awaits it. If it rejects, the envelope is
   * re-added to the store so a future tick retries.
   */
  readonly onPromote: (env: Envelope<T>) => void | Promise<void>;
  /** Tick interval in milliseconds. Must be > 0. */
  readonly intervalMs: number;
  /** Max envelopes promoted per tick. Default 1000. */
  readonly batchSize?: number;
  /** Optional clock injection. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Optional error sink for `onPromote` failures. The sweeper continues
   * past the error regardless. Default: no-op.
   */
  readonly onPromoteError?: (err: unknown, env: Envelope<T>) => void;
}

const DEFAULT_BATCH_SIZE = 1000;

export class DelayedSweeper<T> {
  private readonly store: DelayedStore<T>;
  private readonly onPromote: (env: Envelope<T>) => void | Promise<void>;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly nowFn: () => number;
  private readonly onPromoteError?: (err: unknown, env: Envelope<T>) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopping = false;
  private inFlight: Promise<DelayedSweepResult> | null = null;

  constructor(opts: DelayedSweeperOptions<T>) {
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new RangeError(
        `intervalMs must be a positive finite number (got ${opts.intervalMs})`,
      );
    }
    if (
      opts.batchSize !== undefined &&
      (!Number.isFinite(opts.batchSize) || opts.batchSize <= 0)
    ) {
      throw new RangeError(
        `batchSize must be a positive finite number (got ${opts.batchSize})`,
      );
    }
    this.store = opts.store;
    this.onPromote = opts.onPromote;
    this.intervalMs = opts.intervalMs;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.nowFn = opts.now ?? Date.now;
    this.onPromoteError = opts.onPromoteError;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.scheduleNextTick();
  }

  async stop(): Promise<void> {
    if (!this.running && !this.inFlight) return;
    this.stopping = true;
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // sweep() never rejects (errors route through onPromoteError),
        // but be defensive.
      }
    }
  }

  /**
   * Force an immediate sweep. If a sweep is already in flight, waits for
   * it and returns its result.
   */
  async sweep(): Promise<DelayedSweepResult> {
    if (this.inFlight) return this.inFlight;
    const p = this.runSweep();
    this.inFlight = p;
    try {
      return await p;
    } finally {
      if (this.inFlight === p) this.inFlight = null;
    }
  }

  // ---- internals ----------------------------------------------------------

  private scheduleNextTick(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.inFlight) {
        if (this.running && !this.stopping) this.scheduleNextTick();
        return;
      }
      const p = this.runSweep().finally(() => {
        if (this.inFlight === p) this.inFlight = null;
        if (this.running && !this.stopping) this.scheduleNextTick();
      });
      this.inFlight = p;
    }, this.intervalMs);
    if (
      this.timer !== null &&
      typeof (this.timer as { unref?: () => void }).unref === 'function'
    ) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  private async runSweep(): Promise<DelayedSweepResult> {
    const start = this.nowFn();

    // Pop the due batch atomically so onPromote callbacks don't race with
    // concurrent inserts.
    const due = this.store.popDue(start, this.batchSize);
    let promoted = 0;

    for (const env of due) {
      try {
        await this.onPromote(env);
        promoted += 1;
      } catch (err: unknown) {
        if (this.onPromoteError) {
          try {
            this.onPromoteError(err, env);
          } catch {
            // Error-handler faults must not destabilize the sweeper.
          }
        }
        // Re-insert so a future tick retries. delayUntilMs unchanged
        // (already-due → re-promotes immediately on next tick).
        this.store.add(env);
      }
    }

    return { promoted, durationMs: this.nowFn() - start };
  }
}
