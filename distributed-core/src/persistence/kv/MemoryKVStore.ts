/**
 * In-memory reference implementation of `KVStore<K,V>` (Phase A2).
 *
 * Backed by:
 *   - `Map<K, V>` for O(1) point access (`get`, `put`, `delete`, `size`).
 *   - A sorted key array, maintained via binary insertion, for O(log N)
 *     range-scan bound resolution and ordered iteration.
 *
 * No I/O, no fsync. All operations complete synchronously; the `Promise`
 * returns are for interface conformance only. Naturally serialized by the
 * JS event loop — no external locking is required.
 *
 * The `compare` function is caller-supplied and mirrors `RangePartitioner`'s
 * comparator pattern: returns < 0 / 0 / > 0 like `Array.prototype.sort`.
 *
 * Snapshot/restore:
 *   - `snapshot()` builds the entry list in sorted-key order and computes
 *     a SHA-256 over a canonical JSON encoding of those entries (the
 *     entries are already sorted, so the encoding is order-deterministic).
 *   - `restore()` replaces the internal map and sorted-key array atomically
 *     — the new structures are built first, then the references swapped,
 *     so a concurrent reader (which can't actually run mid-method on the JS
 *     event loop, but the property holds for any sync sub-step) never sees
 *     a half-applied state.
 */

import { createHash } from 'crypto';

import type {
  KVEntry,
  KVSnapshot,
  KVStore,
  PagedScanOptions,
  PagedScanResult,
  PaginatedKVStore,
  ScanCursor,
  ScanOptions,
} from './KVStore';

export interface MemoryKVStoreOptions<K> {
  /**
   * Total ordering on keys. Returns < 0 if `a < b`, 0 if equal, > 0 if
   * `a > b`. Mirrors `Array.prototype.sort`'s comparator.
   */
  compare: (a: K, b: K) => number;
}

export class MemoryKVStore<K, V> implements KVStore<K, V>, PaginatedKVStore<K, V> {
  private readonly compare: (a: K, b: K) => number;
  private values: Map<K, V> = new Map();
  /** Keys, kept sorted by `compare`, parallel to `values`. */
  private sortedKeys: K[] = [];

  constructor(opts: MemoryKVStoreOptions<K>) {
    this.compare = opts.compare;
  }

  async get(key: K): Promise<V | undefined> {
    return this.values.get(key);
  }

  async put(key: K, value: V): Promise<void> {
    if (!this.values.has(key)) {
      this.insertSortedKey(key);
    }
    this.values.set(key, value);
  }

  async delete(key: K): Promise<void> {
    if (!this.values.has(key)) return;
    this.values.delete(key);
    const idx = this.findKeyIndex(key);
    if (idx >= 0) this.sortedKeys.splice(idx, 1);
  }

  async size(): Promise<number> {
    return this.values.size;
  }

  /** Synchronous point read. Returns the value for `key`, or `undefined` if absent. */
  peek(key: K): V | undefined {
    return this.values.get(key);
  }

  /**
   * Synchronous range read. Returns entries where `lo <= key < hi` (half-open),
   * in ascending key order. Matches the default bounds of `scan()`.
   */
  peekRange(lo: K, hi: K): [K, V][] {
    const startIdx = this.lowerBound(lo);
    const endIdx = this.lowerBound(hi) - 1;
    const result: [K, V][] = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const k = this.sortedKeys[i]!;
      const v = this.values.get(k);
      if (v !== undefined) result.push([k, v]);
    }
    return result;
  }

  /**
   * Synchronous full-range iterator. Yields entries in comparator-sorted key
   * order. The iterator captures a snapshot of the sortedKeys reference at
   * creation; mutations during iteration may or may not be visible (matches
   * the snapshot-at-start behaviour of `scan()`).
   */
  *peekEntries(): IterableIterator<[K, V]> {
    const keys = this.sortedKeys;
    const vals = this.values;
    for (const k of keys) {
      const v = vals.get(k);
      if (v !== undefined) yield [k, v];
    }
  }

  /** Synchronous size. Mirrors `await size()`. */
  peekSize(): number {
    return this.values.size;
  }

  scan(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>> {
    return this.makeScanIterable(opts, /* reverse */ false);
  }

  scanReverse(opts: ScanOptions<K>): AsyncIterable<KVEntry<K, V>> {
    return this.makeScanIterable(opts, /* reverse */ true);
  }

  // --- U6: paginated scan -------------------------------------------------

  async scanPaged(opts: PagedScanOptions<K>): Promise<PagedScanResult<K, V>> {
    return this.scanPagedImpl(opts, /* reverse */ false);
  }

  async scanPagedReverse(
    opts: PagedScanOptions<K>,
  ): Promise<PagedScanResult<K, V>> {
    return this.scanPagedImpl(opts, /* reverse */ true);
  }

  /**
   * Paged scan core. Honors `lo`/`hi` bounds AND the cursor's resume point
   * (which strictly tightens one end of the range). Always returns an
   * explicit `nextCursor` — non-null only when the page is full AND there
   * are more in-range keys remaining.
   *
   * Cursor mismatch (forward cursor handed to reverse scan, or vice versa)
   * throws; this is documented and intentional.
   */
  private scanPagedImpl(
    opts: PagedScanOptions<K>,
    reverse: boolean,
  ): PagedScanResult<K, V> {
    // limit:0 is a documented degenerate case → empty page, null cursor.
    // Treat undefined limit as "no cap"; a cursor would be meaningless if
    // we returned the whole range, but the brief only requires a null
    // cursor when the scan reaches the end. We still null the cursor when
    // results don't saturate the limit (or when no limit is set and the
    // whole range is consumed).
    if (opts.limit === 0) {
      return { entries: [], nextCursor: null };
    }

    // Decode the resume cursor (if any) and tighten bounds.
    const expectedDirection: ScanDirection = reverse ? 'reverse' : 'forward';
    const tightened = this.applyCursor(opts, expectedDirection);

    const { startIdx, endIdx, limit } = this.resolveBounds(tightened);
    const entries: KVEntry<K, V>[] = [];

    // Sweep the resolved index range, skipping any keys that have been
    // deleted concurrently (matching `makeScanIterable`'s liveness check).
    let cursor = reverse ? endIdx : startIdx;
    while (
      (limit === undefined || entries.length < limit) &&
      (reverse ? cursor >= startIdx : cursor <= endIdx)
    ) {
      const k = this.sortedKeys[cursor]!;
      cursor += reverse ? -1 : 1;
      if (!this.values.has(k)) continue;
      entries.push({ key: k, value: this.values.get(k)! as V });
    }

    // Decide whether to issue a continuation cursor. Only when the page
    // saturated `limit` AND there's at least one more in-range key beyond
    // the last yielded one.
    let nextCursor: ScanCursor | null = null;
    if (
      limit !== undefined &&
      entries.length === limit &&
      this.hasMoreInRange(cursor, startIdx, endIdx, reverse)
    ) {
      const lastKey = entries[entries.length - 1]!.key;
      nextCursor = encodeCursor(lastKey, expectedDirection);
    }

    return { entries, nextCursor };
  }

  /**
   * If `opts.cursor` is set, decode it, validate direction, and return a
   * new options object with `lo`/`loInclusive` (forward) or
   * `hi`/`hiInclusive` (reverse) tightened to resume strictly past the
   * cursor's `lastKey`.
   *
   * "Strictly past" so that resuming from a deleted key correctly skips it
   * AND any intermediate gap to the next live key — `resolveBounds`'s
   * `upperBound`/`lowerBound` calls handle the missing-key case naturally.
   */
  private applyCursor(
    opts: PagedScanOptions<K>,
    expectedDirection: ScanDirection,
  ): ScanOptions<K> {
    if (!opts.cursor) return opts;
    const decoded = decodeCursor<K>(opts.cursor, expectedDirection);
    if (expectedDirection === 'forward') {
      // Resume just AFTER lastKey: tighten lo to (lastKey, ...] —
      // equivalent to setting lo=lastKey, loInclusive=false. If the
      // caller also supplied a `lo`, take whichever is stricter (the
      // higher of the two).
      const cursorLo = decoded.lastKey;
      const callerLoSet = opts.lo !== undefined && opts.lo !== null;
      let lo: K = cursorLo;
      let loInclusive = false;
      if (callerLoSet) {
        const callerLo = opts.lo as K;
        // Pick the stricter (greater) bound. If they tie at the value, we
        // still want loInclusive=false from the cursor.
        const cmp = this.compare(callerLo, cursorLo);
        if (cmp > 0) {
          lo = callerLo;
          loInclusive = opts.loInclusive ?? true;
        } else {
          lo = cursorLo;
          loInclusive = false;
        }
      }
      return { ...opts, lo, loInclusive };
    }
    // Reverse: resume just BEFORE lastKey: tighten hi to [..., lastKey).
    const cursorHi = decoded.lastKey;
    const callerHiSet = opts.hi !== undefined && opts.hi !== null;
    let hi: K = cursorHi;
    let hiInclusive = false;
    if (callerHiSet) {
      const callerHi = opts.hi as K;
      // Pick the stricter (smaller) bound.
      const cmp = this.compare(callerHi, cursorHi);
      if (cmp < 0) {
        hi = callerHi;
        hiInclusive = opts.hiInclusive ?? false;
      } else {
        hi = cursorHi;
        hiInclusive = false;
      }
    }
    return { ...opts, hi, hiInclusive };
  }

  /**
   * After a forward/reverse sweep, return true iff at least one live key
   * remains in `[startIdx, endIdx]` past `cursor`. A live-key check is
   * required because keys may have been deleted between paged calls.
   */
  private hasMoreInRange(
    cursor: number,
    startIdx: number,
    endIdx: number,
    reverse: boolean,
  ): boolean {
    if (reverse) {
      for (let i = cursor; i >= startIdx; i -= 1) {
        if (this.values.has(this.sortedKeys[i]!)) return true;
      }
    } else {
      for (let i = cursor; i <= endIdx; i += 1) {
        if (this.values.has(this.sortedKeys[i]!)) return true;
      }
    }
    return false;
  }

  async snapshot(): Promise<KVSnapshot<K, V>> {
    // sortedKeys is already in canonical (compare-sorted) order, so the
    // snapshot is deterministic without further sorting.
    const entries: KVEntry<K, V>[] = this.sortedKeys.map((k) => ({
      key: k,
      value: this.values.get(k) as V,
    }));
    const checksum = computeChecksum(entries);
    return { entries, checksum };
  }

  async restore(snap: KVSnapshot<K, V>): Promise<void> {
    // Build new structures first so the swap is atomic w.r.t. any sync
    // observer.
    const nextValues = new Map<K, V>();
    const nextKeys: K[] = [];
    for (const e of snap.entries) {
      nextValues.set(e.key, e.value);
      nextKeys.push(e.key);
    }
    // Snapshot entries are expected to be in canonical order, but defensively
    // re-sort with the local comparator. This guards against snapshots
    // produced by an impl whose canonical order disagrees with our local
    // comparator.
    nextKeys.sort(this.compare);
    this.values = nextValues;
    this.sortedKeys = nextKeys;
  }

  // --- internals -----------------------------------------------------------

  /**
   * Lazy async iterable over a (possibly bounded, possibly limited) range of
   * the sorted-key array. Captures a snapshot of the index bounds at
   * iteration start; concurrent mutations during iteration may or may not
   * be visible (consistent with `QueueStore.drain`'s snapshot-at-start
   * behaviour). Yields one entry at a time — the range is NOT materialized
   * up front.
   */
  private makeScanIterable(
    opts: ScanOptions<K>,
    reverse: boolean,
  ): AsyncIterable<KVEntry<K, V>> {
    const { startIdx, endIdx, limit } = this.resolveBounds(opts);
    const keysSnapshot = this.sortedKeys;
    const valuesRef = this.values;

    return {
      [Symbol.asyncIterator]: (): AsyncIterator<KVEntry<K, V>> => {
        let yielded = 0;
        let cursor = reverse ? endIdx : startIdx;
        return {
          async next(): Promise<IteratorResult<KVEntry<K, V>>> {
            if (limit !== undefined && yielded >= limit) {
              return { done: true, value: undefined };
            }
            // Loop to skip keys that may have been deleted mid-iteration —
            // the `values` map is the source of truth for liveness. An
            // iterative form avoids unbounded recursion when many adjacent
            // keys are absent.
            while (reverse ? cursor >= startIdx : cursor <= endIdx) {
              const k = keysSnapshot[cursor]!;
              cursor += reverse ? -1 : 1;
              if (!valuesRef.has(k)) continue;
              const v = valuesRef.get(k)! as V;
              yielded += 1;
              return { done: false, value: { key: k, value: v } };
            }
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  /**
   * Resolve `[startIdx, endIdx]` (inclusive on both ends) into the sorted
   * keys array for the given scan options. Returns `endIdx < startIdx` for
   * empty/degenerate ranges so callers can short-circuit.
   */
  private resolveBounds(opts: ScanOptions<K>): {
    startIdx: number;
    endIdx: number;
    limit: number | undefined;
  } {
    const loInclusive = opts.loInclusive ?? true;
    const hiInclusive = opts.hiInclusive ?? false;
    const lo = opts.lo ?? null;
    const hi = opts.hi ?? null;

    let startIdx: number;
    let endIdx: number;

    if (lo === null) {
      startIdx = 0;
    } else {
      // Lowest index whose key satisfies the lo bound.
      startIdx = loInclusive
        ? this.lowerBound(lo) // first key >= lo
        : this.upperBound(lo); // first key > lo
    }

    if (hi === null) {
      endIdx = this.sortedKeys.length - 1;
    } else {
      // Highest index whose key satisfies the hi bound.
      endIdx = hiInclusive
        ? this.upperBound(hi) - 1 // last key <= hi
        : this.lowerBound(hi) - 1; // last key < hi
    }

    return { startIdx, endIdx, limit: opts.limit };
  }

  // --- sorted-key array helpers --------------------------------------------

  /** Insert `key` into `sortedKeys` at its sorted position. Assumes absent. */
  private insertSortedKey(key: K): void {
    const idx = this.lowerBound(key);
    this.sortedKeys.splice(idx, 0, key);
  }

  /** Index of `key` in `sortedKeys`, or -1. */
  private findKeyIndex(key: K): number {
    const idx = this.lowerBound(key);
    if (idx < this.sortedKeys.length && this.compare(this.sortedKeys[idx]!, key) === 0) {
      return idx;
    }
    return -1;
  }

  /** First index `i` such that `sortedKeys[i] >= key`. */
  private lowerBound(key: K): number {
    let lo = 0;
    let hi = this.sortedKeys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compare(this.sortedKeys[mid]!, key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** First index `i` such that `sortedKeys[i] > key`. */
  private upperBound(key: K): number {
    let lo = 0;
    let hi = this.sortedKeys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compare(this.sortedKeys[mid]!, key) <= 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/**
 * Canonical SHA-256 over an entry list. Entries are assumed already sorted
 * (the snapshot path provides this); we encode each entry in a fixed shape
 * and hash the JSON of the array. Using a single `JSON.stringify` over an
 * already-ordered array yields a deterministic encoding because we control
 * the field order.
 */
function computeChecksum<K, V>(entries: readonly KVEntry<K, V>[]): string {
  // Re-pack each entry as a 2-tuple to fix field order and avoid relying
  // on V8's insertion-order-preserving object semantics.
  const canonical: unknown[] = entries.map((e) => [e.key, e.value]);
  const json = JSON.stringify(canonical);
  return createHash('sha256').update(json).digest('hex');
}

// ---------------------------------------------------------------------------
// U6 cursor codec
// ---------------------------------------------------------------------------

type ScanDirection = 'forward' | 'reverse';

interface DecodedCursor<K> {
  readonly lastKey: K;
  readonly direction: ScanDirection;
}

/**
 * Cursor encoding: base64 of `JSON.stringify({ lastKey, direction })`. The
 * JSON-encoded `lastKey` carries whatever shape `K` JSON-serializes to —
 * for the in-memory reference impl this is sufficient because tests use
 * primitive-keyed stores. Persistent-backend impls may choose richer
 * encodings; the cursor is opaque to consumers.
 */
function encodeCursor<K>(lastKey: K, direction: ScanDirection): ScanCursor {
  const json = JSON.stringify({ lastKey, direction });
  const opaque = Buffer.from(json, 'utf8').toString('base64');
  return { opaque };
}

function decodeCursor<K>(
  cursor: ScanCursor,
  expected: ScanDirection,
): DecodedCursor<K> {
  let payload: { lastKey: K; direction: ScanDirection };
  try {
    const json = Buffer.from(cursor.opaque, 'base64').toString('utf8');
    payload = JSON.parse(json) as { lastKey: K; direction: ScanDirection };
  } catch (err: unknown) {
    throw new Error(
      `MemoryKVStore: malformed scan cursor (${(err as Error).message})`,
    );
  }
  if (payload.direction !== expected) {
    throw new Error(
      `MemoryKVStore: scan cursor direction mismatch — cursor is '${payload.direction}', call expected '${expected}'`,
    );
  }
  return { lastKey: payload.lastKey, direction: payload.direction };
}
