/**
 * In-flight lease tracker (T11 / library-expansion-3).
 *
 * Sync state primitive: tracks the set of currently-leased message ids for a
 * queue (or any work-pool shape). Composes inside a `RaftStateMachine` —
 * `add` / `remove` / `count` / `snapshot` / `restore` are all synchronous,
 * deterministic, and safe to call from `applyCommand`.
 *
 * The async surface is `waitForEmpty(opts)` — a Promise that resolves when
 * the in-flight set transitions to empty (or when an optional timeout
 * elapses). This is what `drain` composes with `Pausable` (T10) to provide
 * the full graceful-shutdown story; see `drain.ts`.
 *
 * Design notes:
 *  - `waitForEmpty` is per-process — pending waiters do not survive
 *    `restore()`. When a follower replays a snapshot, its tracker's
 *    waiters (none, because this is fresh process state) stay empty;
 *    old waiters on the old process are owned by that process.
 *  - `snapshot` returns a *sorted* array so Raft snapshots round-trip
 *    deterministically across replicas regardless of insertion order.
 *  - Clock injection (`now()`) only affects the `durationMs` field on
 *    `waitForEmpty`'s result. The actual wait uses real `setTimeout`,
 *    so tests that need to fast-forward should pair clock injection with
 *    Jest fake timers.
 *  - `add` is idempotent: re-adding an existing id is a no-op (count
 *    unchanged). `remove` returns `true` iff the id was present.
 */

/**
 * Options for constructing an `InMemoryInflightTracker`.
 */
export interface InMemoryInflightTrackerOptions {
  /**
   * Clock injection for deterministic `durationMs` reporting in
   * `waitForEmpty`. Defaults to `Date.now`. Does NOT control the wait
   * timeout itself — that uses real `setTimeout`.
   */
  now?: () => number;
}

/** Options for `InflightTracker.waitForEmpty`. */
export interface WaitForEmptyOptions {
  /**
   * Optional timeout in ms. If omitted, `waitForEmpty` waits indefinitely
   * for the in-flight set to drain.
   */
  timeoutMs?: number;
}

/** Result of `InflightTracker.waitForEmpty`. */
export interface WaitForEmptyResult {
  /**
   * True iff the in-flight set transitioned to empty before the timeout.
   * False on timeout.
   */
  drained: boolean;

  /**
   * Wall-clock duration of the wait (ms), measured against the tracker's
   * injected clock.
   */
  durationMs: number;
}

/**
 * Tracker contract. The reference impl is `InMemoryInflightTracker`;
 * consumers may also implement this directly over their own state.
 */
export interface InflightTracker {
  /** Mark `id` as in-flight. Idempotent — re-adding is a no-op. */
  add(id: string): void;

  /**
   * Mark `id` as no longer in-flight. Returns `true` iff the id was
   * present in the set; `false` is a benign idempotent miss.
   *
   * When this call drops the count to zero, any pending `waitForEmpty`
   * promises are resolved with `drained: true`.
   */
  remove(id: string): boolean;

  /** True iff `id` is currently tracked. */
  has(id: string): boolean;

  /** Number of in-flight ids. */
  count(): number;

  /**
   * Snapshot the current set as a sorted array. Sorted so Raft snapshots
   * are deterministic across replicas regardless of insertion order. Pairs
   * with `restore`.
   */
  snapshot(): readonly string[];

  /**
   * Replace the tracked set with the supplied ids. Pending `waitForEmpty`
   * promises are NOT auto-resolved here — they belong to the calling
   * process and a `restore` is typically a fresh process loading a Raft
   * snapshot (no live waiters yet).
   */
  restore(ids: readonly string[]): void;

  /**
   * Resolve when the in-flight set is (or becomes) empty. Resolves
   * immediately with `drained: true, durationMs: 0` if already empty.
   * If `timeoutMs` is set and the set has not drained by then, resolves
   * with `drained: false`.
   */
  waitForEmpty(opts?: WaitForEmptyOptions): Promise<WaitForEmptyResult>;
}

/**
 * In-memory tracker. Sync state mutations + Promise-based wait.
 */
export class InMemoryInflightTracker implements InflightTracker {
  private readonly inflight = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private readonly now: () => number;

  constructor(opts: InMemoryInflightTrackerOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  add(id: string): void {
    this.inflight.add(id);
  }

  remove(id: string): boolean {
    const had = this.inflight.delete(id);
    if (had && this.inflight.size === 0 && this.waiters.size > 0) {
      const toResolve = [...this.waiters];
      this.waiters.clear();
      for (const w of toResolve) w();
    }
    return had;
  }

  has(id: string): boolean {
    return this.inflight.has(id);
  }

  count(): number {
    return this.inflight.size;
  }

  snapshot(): readonly string[] {
    return [...this.inflight].sort();
  }

  restore(ids: readonly string[]): void {
    this.inflight.clear();
    for (const id of ids) this.inflight.add(id);
  }

  waitForEmpty(opts: WaitForEmptyOptions = {}): Promise<WaitForEmptyResult> {
    const startMs = this.now();
    if (this.inflight.size === 0) {
      return Promise.resolve({ drained: true, durationMs: 0 });
    }

    return new Promise<WaitForEmptyResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onEmpty = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve({ drained: true, durationMs: this.now() - startMs });
      };

      this.waiters.add(onEmpty);

      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.waiters.delete(onEmpty);
          resolve({ drained: false, durationMs: this.now() - startMs });
        }, opts.timeoutMs);
      }
    });
  }
}
