/**
 * CausalStableGC — periodic garbage collector for tombstones in a
 * causally-ordered CRDT. Combines a {@link Tombstoned} adapter (over the
 * CRDT's tombstone set) with a {@link StableFrontierTracker} (the global
 * stable-below threshold) to remove tombstones that are no longer needed
 * for conflict resolution.
 *
 * Soundness
 * ---------
 * On each sweep:
 *   1. `frontier = tracker.stableBelow()`.
 *      If `frontier === null`, the sweep is skipped (the tracker has no
 *      safe bound — see {@link StableFrontierTracker} for why).
 *   2. Iterate the adapter's tombstones. For each `{ key, causalTime }`:
 *        if `causalTime <= frontier`, call `removeTombstone(key)`.
 *
 * The "<= frontier" comparison is the standard HLC total order
 * `(l, c, nodeId)` lex (see {@link HybridLogicalClock.compare}). A
 * tombstone with `causalTime > frontier` is left in place — there may
 * still be a concurrent operation in flight from a peer whose HLC has
 * not yet advanced past it.
 *
 * Metrics
 * -------
 * If a {@link MetricsRegistry} is provided, the GC emits:
 *   - `crdt.gc.sweep.total`        (counter) — sweeps started.
 *   - `crdt.gc.tombstones.scanned` (counter) — tombstones examined.
 *   - `crdt.gc.tombstones.removed` (counter) — tombstones removed.
 *   - `crdt.gc.stable_below`       (gauge)   — last frontier `l` value
 *                                              (or 0 if frontier was null).
 *
 * From U13 (library-expansion-2 / 00-system-context.md § U13).
 */

import { HybridLogicalClock, type HLCTimestamp } from '../HybridLogicalClock';
import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { StableFrontierTracker } from './StableFrontierTracker';
import type { GCResult, Tombstoned } from './Tombstoned';

/** Constructor options for {@link CausalStableGC}. */
export interface CausalStableGCOptions<K> {
  /** The CRDT's tombstone adapter. */
  target: Tombstoned<K>;
  /** Source of the global stable-below threshold. */
  tracker: StableFrontierTracker;
  /** Sweep cadence in milliseconds. Must be > 0. */
  intervalMs: number;
  /** Optional metrics sink. */
  metrics?: MetricsRegistry;
}

/**
 * Periodic causal-stable tombstone GC. See module-level doc for the
 * sweep algorithm and soundness argument.
 */
export class CausalStableGC<K> {
  private readonly target: Tombstoned<K>;
  private readonly tracker: StableFrontierTracker;
  private readonly intervalMs: number;
  private readonly metrics: MetricsRegistry | undefined;

  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private started = false;

  constructor(opts: CausalStableGCOptions<K>) {
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new Error(`CausalStableGC: intervalMs must be > 0, got ${opts.intervalMs}`);
    }
    this.target = opts.target;
    this.tracker = opts.tracker;
    this.intervalMs = opts.intervalMs;
    this.metrics = opts.metrics;
  }

  /** Start the periodic sweep. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => {
      // Best-effort: periodic tombstone GC sweep — errors are non-fatal;
      // next interval will retry.
      void this.sweep().catch((_err: unknown) => { /* periodic sweep */ });
    }, this.intervalMs);
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      (this.timer as unknown as { unref(): void }).unref();
    }
  }

  /** Stop the periodic sweep. Idempotent. */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.sweeping) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Run a single sweep. Exposed for tests, observability, and consumers
   * that want to drive GC manually rather than relying on `setInterval`.
   *
   * Returns the {@link GCResult} for this sweep. If `tracker.stableBelow()`
   * is `null`, returns `{ tombstonesScanned: 0, tombstonesRemoved: 0,
   * stableBelow: null }` and performs no work.
   */
  async sweep(): Promise<GCResult> {
    if (this.sweeping) {
      // Don't run sweeps concurrently; the queued one will pick up
      // anything we missed.
      return {
        tombstonesScanned: 0,
        tombstonesRemoved: 0,
        stableBelow: this.tracker.stableBelow(),
      };
    }
    this.sweeping = true;
    try {
      this.metrics?.counter('crdt.gc.sweep.total').inc();

      const frontier = this.tracker.stableBelow();
      this.metrics?.gauge('crdt.gc.stable_below').set(frontier ? frontier.l : 0);

      if (frontier === null) {
        return { tombstonesScanned: 0, tombstonesRemoved: 0, stableBelow: null };
      }

      // Snapshot the iterator into an array up-front so removeTombstone()
      // calls don't disturb the in-progress iteration of the underlying
      // collection (Set/Map iterators are sensitive to concurrent
      // mutation in many implementations).
      const snapshot: { key: K; causalTime: HLCTimestamp }[] = [];
      for (const t of this.target.tombstones()) {
        snapshot.push(t);
      }

      let removed = 0;
      for (const t of snapshot) {
        if (HybridLogicalClock.compare(t.causalTime, frontier) <= 0) {
          this.target.removeTombstone(t.key);
          removed++;
        }
      }

      this.metrics?.counter('crdt.gc.tombstones.scanned').inc(snapshot.length);
      this.metrics?.counter('crdt.gc.tombstones.removed').inc(removed);

      return {
        tombstonesScanned: snapshot.length,
        tombstonesRemoved: removed,
        stableBelow: frontier,
      };
    } finally {
      this.sweeping = false;
    }
  }
}
