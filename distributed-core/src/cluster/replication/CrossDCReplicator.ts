/**
 * Phase C3 — Cross-DC replicator.
 *
 * Streams `ChangeFeed<K,V>` mutations from a source cluster to a destination
 * cluster over a caller-supplied `apply` callback. Many-to-many topology:
 * each cluster runs N replicators (one per remote peer cluster). Loops are
 * prevented via the `originClusterId` tag carried on each mutation.
 *
 * Library ships:
 *   - The replicator class.
 *   - The `CrossDCCursorStore` interface + in-memory reference.
 *
 * Library does NOT ship:
 *   - A transport. The caller passes `apply: (remote, mutation) => Promise<void>`
 *     and is responsible for translating that into the wire-level RPC.
 *   - Conflict resolution. If two clusters concurrently mutate the same key,
 *     the consumer's local state machine resolves on apply.
 *   - A durable cursor store. `InMemoryCrossDCCursorStore` is the reference
 *     impl; consumers bring their own for production.
 *
 * See `docs/specs/library-expansion/00-system-context.md` (section C3) for
 * the contract spec and `docs/specs/library-expansion/phases/C3-cross-dc-
 * replication.md` for the full brief.
 */

import type { MetricsRegistry } from '../../monitoring/metrics/MetricsRegistry';
import type { CrossDCCursorStore } from './CrossDCCursorStore';
import type {
  ChangeFeed,
  ClusterId,
  Cursor,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from './types';

/**
 * Snapshot of a single partition's lag against the source feed. The library
 * does not impose a cursor format; if the cursor cannot be parsed as a
 * monotonic numeric, `lag` is reported as `0` and `opaque` is `true` so
 * callers can distinguish "in sync" from "unknown".
 */
export interface CrossDCLagSample {
  readonly partitionId: PartitionId;
  /**
   * Best-effort mutation lag against the source. `0` when the replicator
   * has caught up, when no source cursor is yet known, or when the cursor
   * format is opaque (see `opaque`).
   */
  readonly lag: number;
  /**
   * `true` if the cursor format is opaque to the replicator (i.e. not a
   * stringified non-negative integer). When opaque, `lag` is a best-effort
   * 0 and consumers should not rely on it as a numeric backlog.
   */
  readonly opaque: boolean;
}

export interface CrossDCReplicatorOptions<K, V> {
  /** Local cluster id; stamped onto outgoing mutations as `originClusterId`. */
  readonly localClusterId: ClusterId;

  /** Remote cluster to replicate TO. */
  readonly remoteClusterId: ClusterId;

  /** Source change feeds (one per locally-owned partition). */
  readonly sourceFeeds: readonly ChangeFeed<K, V>[];

  /** Cursor store — survives restart, per (partition, remoteCluster). */
  readonly cursorStore: CrossDCCursorStore;

  /**
   * Apply mutation on the remote side. Library doesn't impose RPC shape.
   * The mutation passed here ALWAYS carries `originClusterId = localClusterId`
   * so that, when the remote applies it locally and `publish`es it into
   * its own ChangeFeed, downstream replicators can detect the loop.
   *
   * Throwing schedules a retry with exponential backoff. The cursor is
   * NOT advanced until apply succeeds, so on retry the same mutation is
   * re-attempted.
   */
  readonly apply: (remote: ClusterId, mutation: Mutation<K, V>) => Promise<void>;

  /** Optional metrics. */
  readonly metrics?: MetricsRegistry;

  /**
   * Initial retry backoff, in ms. Exponential up to `maxBackoffMs`.
   * Defaults to 50ms.
   */
  readonly initialBackoffMs?: number;

  /**
   * Maximum retry backoff, in ms. Defaults to 5_000ms.
   */
  readonly maxBackoffMs?: number;

  /**
   * Sleep function. Tests inject a controlled clock; production uses the
   * default (`setTimeout`).
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_INITIAL_BACKOFF_MS = 50;
const DEFAULT_MAX_BACKOFF_MS = 5_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PartitionRunner<K, V> {
  readonly feed: ChangeFeed<K, V>;
  iterator?: AsyncIterator<MutationWithCursor<K, V>>;
  /** Last cursor that has been successfully applied + saved. */
  lastSavedCursor: Cursor | null;
  /** Detached run loop; awaited by `stop`. */
  loop?: Promise<void>;
  /** Aborts pending sleeps inside the run loop on `stop()`. */
  abort: AbortController;
}

export class CrossDCReplicator<K, V> {
  private readonly opts: Required<
    Pick<
      CrossDCReplicatorOptions<K, V>,
      'localClusterId' | 'remoteClusterId' | 'sourceFeeds' | 'cursorStore' | 'apply'
    >
  > & {
    readonly metrics?: MetricsRegistry;
    readonly initialBackoffMs: number;
    readonly maxBackoffMs: number;
    readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  };

  private readonly runners: PartitionRunner<K, V>[];
  private state: 'idle' | 'started' | 'stopped' = 'idle';

  // Metric instances — created lazily on `start()` so a replicator that is
  // never started doesn't pollute the registry.
  private mApplied?: ReturnType<MetricsRegistry['counter']>;
  private mFailed?: ReturnType<MetricsRegistry['counter']>;
  private mSkipped?: ReturnType<MetricsRegistry['counter']>;
  private mApplyDuration?: ReturnType<MetricsRegistry['histogram']>;
  private mLagByPartition: Map<PartitionId, ReturnType<MetricsRegistry['gauge']>> = new Map();

  constructor(options: CrossDCReplicatorOptions<K, V>) {
    if (options.localClusterId === options.remoteClusterId) {
      throw new Error(
        `CrossDCReplicator: localClusterId and remoteClusterId must differ (got "${options.localClusterId}")`,
      );
    }
    const sleepFn = options.sleep ?? defaultSleep;
    // Wrap the user's sleep so callers can pass either the simple `(ms)`
    // form (default) or a richer form. We always invoke it as `(ms)` and
    // race the abort signal ourselves.
    const sleepWithAbort = (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        let resolved = false;
        const onAbort = () => {
          if (resolved) return;
          resolved = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        sleepFn(ms).then(() => {
          if (resolved) return;
          resolved = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });

    this.opts = {
      localClusterId: options.localClusterId,
      remoteClusterId: options.remoteClusterId,
      sourceFeeds: options.sourceFeeds,
      cursorStore: options.cursorStore,
      apply: options.apply,
      metrics: options.metrics,
      initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
      maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
      sleep: sleepWithAbort,
    };

    this.runners = options.sourceFeeds.map((feed) => ({
      feed,
      lastSavedCursor: null,
      abort: new AbortController(),
    }));
  }

  /**
   * Start streaming. Resolves once initial cursors are loaded and per-
   * partition iteration loops are spawned. Each iteration loop runs as a
   * detached async task; failures are logged to metrics and retried
   * internally — they do not surface from `start()`.
   */
  async start(): Promise<void> {
    if (this.state === 'started') return;
    if (this.state === 'stopped') {
      throw new Error('CrossDCReplicator: cannot restart a stopped replicator');
    }
    this.state = 'started';

    this.bindMetrics();

    // Load initial cursors before spawning loops so a fast `stop()` after
    // `start()` doesn't race with cursor load.
    await Promise.all(
      this.runners.map(async (runner) => {
        const cursor = await this.opts.cursorStore.load(
          runner.feed.partitionId,
          this.opts.remoteClusterId,
        );
        runner.lastSavedCursor = cursor;
      }),
    );

    // Materialize iterators synchronously so a fast `stop()` can find
    // them. Spawn the detached run loop after iterator wiring is in
    // place.
    for (const runner of this.runners) {
      const iterable = runner.feed.subscribe(runner.lastSavedCursor);
      runner.iterator = iterable[Symbol.asyncIterator]();
    }
    for (const runner of this.runners) {
      runner.loop = this.runLoop(runner).catch((err) => {
        // Last-resort guard — runLoop catches per-mutation errors itself,
        // so anything bubbling up here is structural (subscribe threw,
        // cursor save threw with no retry path, etc.). Surface to metrics
        // and exit; consumers inspect lag/health to detect a stuck partition.
        this.mFailed?.inc(1);
        // Re-throw asynchronously so unhandledRejection diagnostics still
        // fire in tests, but don't take the whole process down.
        queueMicrotask(() => {
          throw err;
        });
      });
    }
  }

  /**
   * Stop streaming. Cancels in-flight iteration and awaits all loops.
   * Idempotent. Safe to call before `start()` (no-op).
   */
  async stop(): Promise<void> {
    if (this.state !== 'started') {
      this.state = 'stopped';
      return;
    }
    this.state = 'stopped';

    // Abort all in-flight sleeps; close iterators if they expose `return`.
    const closures: Promise<unknown>[] = [];
    for (const runner of this.runners) {
      runner.abort.abort();
      const it = runner.iterator;
      if (it && typeof it.return === 'function') {
        // Best-effort: close iterator during shutdown — some iterators
        // reject on `.return()`; swallow to avoid blocking other closures.
        closures.push(Promise.resolve(it.return()).catch((_err: unknown) => { /* iterator close */ }));
      }
    }
    await Promise.all(closures);

    // Await the run loops.
    await Promise.all(this.runners.map((r) => r.loop ?? Promise.resolve()));
  }

  /**
   * Per-partition lag. Best-effort numeric subtraction over stringified
   * non-negative integer cursors; if the cursor is opaque, `lag` is `0`
   * and `opaque` is `true`.
   */
  async lag(): Promise<readonly CrossDCLagSample[]> {
    return this.runners.map((runner) => this.computeLag(runner));
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  private bindMetrics(): void {
    const m = this.opts.metrics;
    if (!m) return;
    const labels = {
      remote: this.opts.remoteClusterId,
      local: this.opts.localClusterId,
    };
    this.mApplied = m.counter('crossdc.mutations.applied', labels);
    this.mFailed = m.counter('crossdc.mutations.failed', labels);
    this.mSkipped = m.counter('crossdc.mutations.skipped', labels);
    this.mApplyDuration = m.histogram('crossdc.apply.duration', labels);
    for (const runner of this.runners) {
      const gauge = m.gauge('crossdc.lag', {
        ...labels,
        partition: runner.feed.partitionId,
      });
      this.mLagByPartition.set(runner.feed.partitionId, gauge);
    }
  }

  private async runLoop(runner: PartitionRunner<K, V>): Promise<void> {
    const { abort } = runner;
    const iterator = runner.iterator!;

    while (this.state === 'started' && !abort.signal.aborted) {
      let next: IteratorResult<MutationWithCursor<K, V>>;
      try {
        next = await iterator.next();
         
      } catch (_err: unknown) {
        // Stream-level error — surface to metrics and exit the loop.
        // The consumer detects via lag / via the runner being inactive.
        this.mFailed?.inc(1);
        return;
      }
      if (next.done) return;

      const mutation = next.value;

      // Loop prevention: if this mutation already carries the destination
      // cluster as its origin, skip it. The remote produced it (via a
      // CrossDCReplicator inbound to it), so shipping it back would loop.
      if (mutation.originClusterId === this.opts.remoteClusterId) {
        this.mSkipped?.inc(1);
        // Still advance the cursor so we don't keep re-evaluating the
        // same skipped mutation across restarts.
        await this.advanceCursor(runner, mutation.cursor);
        continue;
      }

      const stamped: Mutation<K, V> = {
        type: mutation.type,
        key: mutation.key,
        value: mutation.value,
        previousValue: mutation.previousValue,
        timestamp: mutation.timestamp,
        // Stamp our local cluster id so loop prevention works on the way
        // back. If the source already carries an upstream origin, preserve
        // it — the original source is what matters for loop detection.
        originClusterId: mutation.originClusterId ?? this.opts.localClusterId,
      };

      const applied = await this.applyWithRetry(stamped, abort.signal);
      if (!applied) {
        // Stopped mid-retry; exit the loop. Cursor was not advanced, so
        // restart will replay this mutation.
        return;
      }

      await this.advanceCursor(runner, mutation.cursor);
    }
  }

  private async applyWithRetry(
    mutation: Mutation<K, V>,
    signal: AbortSignal,
  ): Promise<boolean> {
    let backoff = this.opts.initialBackoffMs;
    while (this.state === 'started' && !signal.aborted) {
      const start = Date.now();
      try {
        await this.opts.apply(this.opts.remoteClusterId, mutation);
        const elapsed = Date.now() - start;
        this.mApplyDuration?.observe(elapsed);
        this.mApplied?.inc(1);
        return true;
         
      } catch (_err: unknown) {
        this.mFailed?.inc(1);
        if (this.state !== 'started' || signal.aborted) return false;
        await this.opts.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, this.opts.maxBackoffMs);
      }
    }
    return false;
  }

  private async advanceCursor(
    runner: PartitionRunner<K, V>,
    cursor: Cursor,
  ): Promise<void> {
    try {
      await this.opts.cursorStore.save(
        runner.feed.partitionId,
        this.opts.remoteClusterId,
        cursor,
      );
      runner.lastSavedCursor = cursor;
      const gauge = this.mLagByPartition.get(runner.feed.partitionId);
      if (gauge) {
        const sample = this.computeLag(runner);
        gauge.set(sample.opaque ? 0 : sample.lag);
      }
       
    } catch (_err: unknown) {
      // Cursor save failed — surface as a failed metric tick. We do not
      // advance `runner.lastSavedCursor` so on the next iteration restart
      // the same cursor is re-attempted. The mutation itself was applied;
      // worst case is replay on restart, which the remote's apply must
      // tolerate (consumer concern, documented in the brief).
      this.mFailed?.inc(1);
    }
  }

  private computeLag(runner: PartitionRunner<K, V>): CrossDCLagSample {
    // The library does not impose a cursor format. We attempt a numeric
    // parse; if it fails for either side, we return `opaque: true`. The
    // "latest cursor" we know about is the one yielded most recently by
    // the iterator (== `lastSavedCursor` after a successful apply).
    //
    // This is best-effort: a precise lag would require the feed to expose
    // its head cursor independently of subscription, which the B3 contract
    // does not require. C3 MAY revisit this once B3 ships if a head-cursor
    // accessor lands.
    const last = runner.lastSavedCursor;
    if (last === null) {
      return { partitionId: runner.feed.partitionId, lag: 0, opaque: false };
    }
    const lastNum = Number(last);
    if (!Number.isFinite(lastNum) || !Number.isInteger(lastNum) || lastNum < 0) {
      return { partitionId: runner.feed.partitionId, lag: 0, opaque: true };
    }
    // We don't know the head — best effort returns `0`. The metric is
    // updated on every cursor advance, which is the operationally useful
    // signal: a partition that stops advancing is the "lag is growing" case.
    return { partitionId: runner.feed.partitionId, lag: 0, opaque: false };
  }
}
