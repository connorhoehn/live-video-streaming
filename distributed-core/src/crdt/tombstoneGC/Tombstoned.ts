/**
 * Tombstoned<K> — adapter the CRDT implementation provides to expose its
 * tombstones to {@link CausalStableGC}. The library does NOT modify the
 * existing CRDT classes; instead each CRDT that wants causal-stable GC
 * supplies a `Tombstoned<K>` adapter.
 *
 * Contract:
 *   - `tombstones()` enumerates the CRDT's current tombstones with their
 *     causal time (HLC). The iterator MUST be stable across the call to
 *     `removeTombstone`; a typical implementation snapshots the current
 *     tombstone set into a fresh array up-front.
 *   - `removeTombstone(key)` removes the tombstone with the given key
 *     from the CRDT. The CRDT MUST be safe to remove (i.e. the GC has
 *     already verified the tombstone is causally stable).
 *
 * The tombstone identity (key) is opaque to the GC. CRDTs may use any
 * stable key (string, struct, dot, etc.) so long as
 * `tombstones()`/`removeTombstone()` agree on its identity.
 *
 * See `CausalStableGC` for the sweep loop and `StableFrontierTracker`
 * for how the global stable-below threshold is computed.
 *
 * From U13 (library-expansion-2 / 00-system-context.md § U13).
 */

import type { HLCTimestamp } from '../HybridLogicalClock';

/**
 * Adapter that exposes a CRDT's tombstones to {@link CausalStableGC}.
 *
 * @typeParam K — the tombstone identity used by the CRDT.
 */
export interface Tombstoned<K> {
  /**
   * Iterate all current tombstones with their causal time. The returned
   * iterator MUST be safe to consume even while {@link removeTombstone}
   * is called for some of the yielded keys (typical implementations
   * snapshot into a fresh array).
   */
  tombstones(): IterableIterator<{ key: K; causalTime: HLCTimestamp }>;

  /**
   * Remove a tombstone. Caller has already verified the tombstone is
   * causally stable (its `causalTime <= stableBelow`). Implementations
   * should treat unknown keys as a no-op rather than throwing — sweeps
   * may race with concurrent CRDT mutations.
   */
  removeTombstone(key: K): void;
}

/**
 * Result of a single {@link CausalStableGC.sweep} invocation. Useful for
 * tests, observability, and consumer-side metrics.
 */
export interface GCResult {
  /** Number of tombstones examined during this sweep. */
  readonly tombstonesScanned: number;
  /** Number of tombstones removed (those with `causalTime <= stableBelow`). */
  readonly tombstonesRemoved: number;
  /**
   * The frontier used for this sweep. `null` means the tracker had no
   * usable global frontier at sweep time (e.g. a peer never reported);
   * the sweep was skipped — `tombstonesScanned` and `tombstonesRemoved`
   * are both 0.
   */
  readonly stableBelow: HLCTimestamp | null;
}
