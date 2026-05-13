/**
 * StableFrontierTracker — aggregates per-replica HLC frontiers across the
 * cluster and computes the **global stable-below** threshold: the highest
 * HLC timestamp such that every replica's local HLC has advanced past it.
 *
 * Tombstones with causal time `<= stableBelow` are causally stable — no
 * concurrent operation can be observed in the future that needs them
 * for conflict resolution — and may be safely garbage-collected by
 * {@link CausalStableGC}.
 *
 * Safety
 * ------
 * The critical correctness rule is **non-regression under uncertainty**:
 *
 *  - If a peer has reported a frontier, its last-known frontier bounds
 *    the global stableBelow.
 *  - If a peer has NEVER reported a frontier (e.g. permanent partition,
 *    fresh node), the tracker MUST return `null` — there is no valid
 *    global stable-below until every member has been heard from.
 *  - If a peer was reachable then becomes unreachable, the tracker MUST
 *    pin to the peer's last-known frontier (do not advance past it).
 *
 * In other words: the tracker prefers stalling (`null` or pinned to last
 * known) over a wrong/unsafe advance.
 *
 * Polling model
 * -------------
 * `start()` schedules a periodic poll on `intervalMs`. Each poll:
 *
 *  1. Reads `localFrontier()` (the local node's HLC max).
 *  2. For every member, calls `fetchPeerFrontier(peer)` (best-effort —
 *     a thrown error or `null` is treated as "no fresh data this tick";
 *     the tracker keeps the peer's last-known frontier if any).
 *  3. Computes `stableBelow` = `min` of all members' known frontiers.
 *     Returns `null` if any current member has never reported.
 *
 * The local node's frontier participates in the min just like any peer's.
 *
 * From U13 (library-expansion-2 / 00-system-context.md § U13).
 */

import { HybridLogicalClock, type HLCTimestamp } from '../HybridLogicalClock';

/**
 * Constructor options for {@link StableFrontierTracker}.
 */
export interface StableFrontierTrackerOptions {
  /** Local node identifier (used to skip self-fetch and label metrics). */
  localNodeId: string;
  /**
   * Cluster member ids, evaluated lazily on each poll so membership
   * changes are picked up automatically.
   */
  members: () => readonly string[];
  /**
   * Fetch a peer's current HLC frontier. Returning `null` or rejecting
   * is treated as "no fresh report this tick" — the tracker keeps the
   * peer's last-known frontier (or stays at `null` if never reported).
   */
  fetchPeerFrontier: (peer: string) => Promise<HLCTimestamp | null>;
  /** Local HLC frontier source. */
  localFrontier: () => HLCTimestamp;
  /** Aggregate cadence in milliseconds. Must be > 0. */
  intervalMs: number;
}

/**
 * Polls peer HLC frontiers and exposes the global stable-below threshold.
 *
 * Lifecycle:
 *   const tracker = new StableFrontierTracker({...});
 *   await tracker.start();
 *   ...
 *   await tracker.stop();
 *
 * `stableBelow()` may be called at any time (including before `start()`);
 * it returns the cached value from the most recent poll, or `null` if no
 * complete poll has yet succeeded.
 */
export class StableFrontierTracker {
  private readonly localNodeId: string;
  private readonly membersFn: () => readonly string[];
  private readonly fetchPeerFrontier: (peer: string) => Promise<HLCTimestamp | null>;
  private readonly localFrontierFn: () => HLCTimestamp;
  private readonly intervalMs: number;

  /**
   * Last-known frontier per peer. A peer is present here if and only if
   * it has reported at least once. The value is monotonic per peer:
   * incoming reports that would regress are clamped to the existing
   * value (defense in depth — peers should already report monotonically).
   */
  private readonly knownFrontiers = new Map<string, HLCTimestamp>();

  /** Last computed global stable-below. `null` until a complete poll succeeds. */
  private cachedStableBelow: HLCTimestamp | null = null;

  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private started = false;

  constructor(opts: StableFrontierTrackerOptions) {
    if (!Number.isFinite(opts.intervalMs) || opts.intervalMs <= 0) {
      throw new Error(`StableFrontierTracker: intervalMs must be > 0, got ${opts.intervalMs}`);
    }
    this.localNodeId = opts.localNodeId;
    this.membersFn = opts.members;
    this.fetchPeerFrontier = opts.fetchPeerFrontier;
    this.localFrontierFn = opts.localFrontier;
    this.intervalMs = opts.intervalMs;
  }

  /**
   * Current globally-stable HLC frontier. Tombstones with causal time
   * `<= stableBelow` are safe to GC. Returns `null` if any current
   * member has never reported a frontier — in that case the tracker
   * has no safe global bound and consumers MUST skip GC this tick.
   */
  stableBelow(): HLCTimestamp | null {
    return this.cachedStableBelow;
  }

  /** Start the periodic poll. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Run one poll up-front so `stableBelow()` becomes meaningful as
    // soon as start() resolves (as long as all peers respond).
    await this.poll();
    this.timer = setInterval(() => {
      // Fire-and-forget; errors inside poll() are swallowed below.
      void this.poll();
    }, this.intervalMs);
    // Prevent the tracker from holding the Node.js event loop open.
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      (this.timer as unknown as { unref(): void }).unref();
    }
  }

  /** Stop the periodic poll. Idempotent. */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Wait for an in-flight poll to settle so callers can rely on
    // `stop()` meaning "no further mutation of cachedStableBelow".
    while (this.polling) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Run a single poll cycle synchronously-as-possible. Exposed for tests
   * and consumers that want to drive the tracker manually rather than
   * relying on `setInterval`.
   */
  async poll(): Promise<HLCTimestamp | null> {
    if (this.polling) {
      // Re-entrancy guard. Returning the cached value here is safe; the
      // in-flight poll will refresh it.
      return this.cachedStableBelow;
    }
    this.polling = true;
    try {
      // Snapshot membership at top of poll. Membership changes between
      // start-of-poll and end-of-poll are deferred to the next tick —
      // this is intentional, see "Membership change mid-sweep" in the
      // adversarial scenarios.
      const members = Array.from(new Set(this.membersFn()));

      // Local frontier — always present, always fresh.
      const localFrontier = this.localFrontierFn();
      this.recordReport(this.localNodeId, localFrontier);

      // Fetch every non-local peer in parallel; tolerate failures.
      const peerIds = members.filter((m) => m !== this.localNodeId);
      const fetches = peerIds.map(async (peer) => {
        try {
          const ts = await this.fetchPeerFrontier(peer);
          if (ts !== null && ts !== undefined) {
            this.recordReport(peer, ts);
          }
          // null / undefined: keep last-known (no-op).
        } catch {
          // Network/transport error: keep last-known (no-op).
        }
      });
      await Promise.all(fetches);

      // Compute new stable-below. If any current member has never
      // reported, stableBelow is null (safety property).
      let candidate: HLCTimestamp | null = null;
      let allKnown = true;
      for (const m of members) {
        const known = this.knownFrontiers.get(m);
        if (!known) {
          allKnown = false;
          break;
        }
        if (candidate === null || HybridLogicalClock.compare(known, candidate) === -1) {
          candidate = known;
        }
      }
      if (!allKnown) {
        this.cachedStableBelow = null;
      } else {
        this.cachedStableBelow = candidate;
      }
      return this.cachedStableBelow;
    } finally {
      this.polling = false;
    }
  }

  /**
   * Record a peer report. Monotonic-per-peer: a regressing report is
   * clamped to the existing value. (Peers should already report
   * monotonically because HLC is monotonic per node, but this is a
   * cheap defense against buggy peers.)
   */
  private recordReport(peer: string, ts: HLCTimestamp): void {
    const prior = this.knownFrontiers.get(peer);
    if (prior && HybridLogicalClock.compare(ts, prior) === -1) {
      // Regression — keep prior.
      return;
    }
    this.knownFrontiers.set(peer, ts);
  }
}
