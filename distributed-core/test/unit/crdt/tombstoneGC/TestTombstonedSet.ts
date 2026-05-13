/**
 * TestTombstonedSet — reference {@link Tombstoned} adapter used by U13
 * unit, PBT, and integration tests. NOT a public library type — strictly
 * a test helper.
 *
 * Models a CRDT that stores tombstones as `{ key, causalTime }` records.
 * Add a tombstone with `add(key, ts)`. The adapter exposes `tombstones()`
 * and `removeTombstone(key)` per the {@link Tombstoned} contract.
 *
 * The "causal-stable merged state" used in property tests is reproduced
 * by `liveTombstones()` (the survivors after GC), or `allHistory()`
 * (every tombstone ever added) for invariant checks.
 */

import type { HLCTimestamp } from '../../../../src/crdt/HybridLogicalClock';
import type { Tombstoned } from '../../../../src/crdt/tombstoneGC/Tombstoned';

export class TestTombstonedSet<K> implements Tombstoned<K> {
  private readonly current = new Map<K, HLCTimestamp>();
  /** Every tombstone ever added, including those later removed by GC. */
  private readonly history: { key: K; causalTime: HLCTimestamp }[] = [];

  add(key: K, causalTime: HLCTimestamp): void {
    this.current.set(key, causalTime);
    this.history.push({ key, causalTime });
  }

  has(key: K): boolean {
    return this.current.has(key);
  }

  size(): number {
    return this.current.size;
  }

  liveTombstones(): { key: K; causalTime: HLCTimestamp }[] {
    return Array.from(this.current.entries()).map(([key, causalTime]) => ({
      key,
      causalTime,
    }));
  }

  allHistory(): { key: K; causalTime: HLCTimestamp }[] {
    return this.history.slice();
  }

  // ── Tombstoned<K> ──

  *tombstones(): IterableIterator<{ key: K; causalTime: HLCTimestamp }> {
    // Snapshot to a fresh array so the GC can call removeTombstone()
    // mid-iteration safely. Yielding from this.current's iterator
    // directly would be brittle.
    const snapshot = Array.from(this.current.entries()).map(([key, causalTime]) => ({
      key,
      causalTime,
    }));
    for (const t of snapshot) yield t;
  }

  removeTombstone(key: K): void {
    this.current.delete(key);
  }
}
