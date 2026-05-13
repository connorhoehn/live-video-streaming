/**
 * Phase B3 — `InMemoryChangeFeed`.
 *
 * Bounded ring-buffer reference implementation of `ChangeFeed<K,V>`.
 *
 * LOSSY contract: when the buffer is full, the oldest mutation is dropped
 * to make room for the new one. Subscribers whose resume cursor points at
 * an evicted mutation receive a `CursorEvictedError` from their iterator;
 * they must snapshot the underlying state and resubscribe with `null`.
 *
 * Consumers requiring durable / lossless change feeds wire their own
 * implementation over WAL or RaftLog — the library does not ship a
 * filesystem-backed feed (per the foundation rationale's "library ships
 * interfaces + in-memory references; consumers bring durability" rule).
 *
 * Cursor encoding: monotonic per-feed sequence number, serialized as a
 * decimal string ('0', '1', '2', …).
 */

import type {
  ChangeFeed,
  Cursor,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from './ChangeFeed';
import { CursorEvictedError } from './ChangeFeed';

interface RingEntry<K, V> {
  readonly seq: number;
  readonly mutation: Mutation<K, V>;
}

interface Waiter {
  resolve(): void;
}

export interface InMemoryChangeFeedOptions {
  /** Bounded buffer size. Default 10_000. */
  capacity?: number;
}

export class InMemoryChangeFeed<K, V> implements ChangeFeed<K, V> {
  public readonly partitionId: PartitionId;
  private readonly capacity: number;

  /**
   * Sliding window of retained mutations. Index 0 is the oldest. We use a
   * plain array with `shift()` on overflow; capacity is bounded so the
   * cost is acceptable for the in-memory reference impl. Consumers needing
   * higher publish throughput should implement their own backing.
   */
  private readonly buffer: RingEntry<K, V>[] = [];

  /** Next sequence to assign on publish (monotonic from 0). */
  private nextSeq = 0;

  /** Active waiters — resolved on every publish to wake subscribers. */
  private readonly waiters: Set<Waiter> = new Set();

  constructor(partitionId: PartitionId, opts: InMemoryChangeFeedOptions = {}) {
    this.partitionId = partitionId;
    const cap = opts.capacity ?? 10_000;
    if (!Number.isInteger(cap) || cap <= 0) {
      throw new Error(
        `InMemoryChangeFeed: capacity must be a positive integer (got ${cap})`,
      );
    }
    this.capacity = cap;
  }

  // --- ChangeFeed interface --------------------------------------------------

  publish(mutation: Mutation<K, V>): void {
    const seq = this.nextSeq++;
    const entry: RingEntry<K, V> = { seq, mutation };

    // Drop oldest on overflow. LOSSY contract — never throw.
    if (this.buffer.length >= this.capacity) {
      this.buffer.shift();
    }
    this.buffer.push(entry);

    // Wake every subscriber. Each will re-check its position; some will
    // yield, others will go back to waiting.
    this.wakeAll();
  }

  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K, V>> {
    return new SubscribeIterable<K, V>(this, cursor);
  }

  /**
   * Lifecycle no-ops for the in-memory reference impl. Idempotent.
   * Durable consumer impls override these to open / close handles.
   */
  /**
   * Non-blocking synchronous drain. Returns up to `limit` mutations starting
   * from immediately AFTER `fromCursor` (or the oldest retained entry when
   * `fromCursor` is null). Returns immediately even if the buffer is empty.
   *
   * Designed for DDB-Streams-style request/response consumers that cannot use
   * the async `subscribe()` iterator.
   *
   * `nextCursor`: pass back into the next `drain()` call as `fromCursor` to
   * resume without gaps. When no records are returned it still moves forward
   * so the next call re-checks from the same position.
   *
   * `evicted`: set to `true` when `fromCursor` refers to an evicted mutation;
   * the consumer should snapshot the underlying state and re-drain from `null`.
   */
  drain(
    fromCursor: Cursor | null,
    limit: number,
  ): { records: MutationWithCursor<K, V>[]; nextCursor: Cursor; evicted?: boolean } {
    if (limit <= 0) {
      const next = this.buffer.length > 0 ? this.buffer[0]!.seq : this.nextSeq;
      return { records: [], nextCursor: encodeCursor(next - 1) };
    }

    let evicted: boolean | undefined;
    let startSeq: number;

    if (fromCursor === null) {
      startSeq = this.buffer.length > 0 ? this.buffer[0]!.seq : this.nextSeq;
    } else {
      const wantedSeq = decodeCursor(fromCursor) + 1;
      const oldestRetained = this.buffer.length > 0 ? this.buffer[0]!.seq : null;
      if (oldestRetained !== null && wantedSeq < oldestRetained) {
        evicted = true;
        startSeq = oldestRetained;
      } else {
        startSeq = wantedSeq;
      }
    }

    const records: MutationWithCursor<K, V>[] = [];
    let idx = this._indexOfSeqAtLeast(startSeq);

    if (idx !== -1) {
      while (records.length < limit && idx < this.buffer.length) {
        const entry = this.buffer[idx++]!;
        records.push({ ...entry.mutation, cursor: encodeCursor(entry.seq) });
      }
    }

    const nextCursor =
      records.length > 0
        ? records[records.length - 1]!.cursor
        : encodeCursor(startSeq - 1);

    return { records, nextCursor, ...(evicted ? { evicted } : {}) };
  }

  /**
   * Cursor of the most-recently published mutation. When nothing has been
   * published, returns the seed cursor `'-1'` — passing it back into
   * `drain(seed, limit)` would start from seq 0 (the very first mutation).
   * Mirrors `drain()`'s `nextCursor=encodeCursor(startSeq - 1)` empty-result
   * shape so callers have one consistent cursor convention.
   */
  latestCursor(): Cursor {
    return encodeCursor(this.nextSeq - 1);
  }

  /**
   * Cursor of the oldest still-buffered mutation, or null if the buffer is
   * empty. To `drain()` from the oldest entry, callers can either pass null
   * to `drain(null, limit)` (which already starts from oldest) OR pass
   * `encodeCursor(decodeCursor(oldestCursor()) - 1)` to drain inclusive of
   * the oldest. Returns null on empty so consumers can detect "nothing
   * buffered" without parsing a sentinel cursor value.
   */
  oldestCursor(): Cursor | null {
    return this.buffer.length === 0 ? null : encodeCursor(this.buffer[0]!.seq);
  }

  async start(): Promise<void> {
    /* no-op */
  }

  async stop(): Promise<void> {
    // Wake any active subscribers. Consumers with `for await ... of` loops
    // will re-check buffer state and either continue or detect their own
    // termination via an external flag. The in-memory feed has no per-
    // subscriber resources to release.
    this.wakeAll();
  }

  // --- Internals exposed to SubscribeIterable -------------------------------

  /** @internal */
  _oldestSeq(): number | null {
    return this.buffer.length === 0 ? null : this.buffer[0]!.seq;
  }

  /** @internal — `nextSeq` value. */
  _nextSeq(): number {
    return this.nextSeq;
  }

  /**
   * Linear scan for the first index whose seq >= `wanted`. Buffer is
   * strictly seq-monotonic so a binary search would also work; linear is
   * fine at the in-memory ref's capacity (default 10k).
   * @internal
   */
  _indexOfSeqAtLeast(wanted: number): number {
    for (let i = 0; i < this.buffer.length; i++) {
      if (this.buffer[i]!.seq >= wanted) return i;
    }
    return -1;
  }

  /** @internal */
  _entryAt(index: number): RingEntry<K, V> {
    return this.buffer[index]!;
  }

  /** @internal */
  _bufferLength(): number {
    return this.buffer.length;
  }

  /** @internal */
  _addWaiter(w: Waiter): void {
    this.waiters.add(w);
  }

  /** @internal */
  _removeWaiter(w: Waiter): void {
    this.waiters.delete(w);
  }

  private wakeAll(): void {
    if (this.waiters.size === 0) return;
    const toWake = Array.from(this.waiters);
    this.waiters.clear();
    for (const w of toWake) w.resolve();
  }
}

// --- Subscribe iterable ------------------------------------------------------

/**
 * Per-subscribe AsyncIterable. We implement the iterator manually (rather
 * than as an async generator) so `return()` can synchronously detach the
 * subscriber's waiter and resolve any in-flight `await` — async generators
 * queue `return()` behind any pending `await`, which would leave a
 * cancelled subscriber waiting until the next `publish()`.
 */
class SubscribeIterable<K, V>
  implements AsyncIterable<MutationWithCursor<K, V>>
{
  constructor(
    private readonly feed: InMemoryChangeFeed<K, V>,
    private readonly cursor: Cursor | null,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<MutationWithCursor<K, V>> {
    return new SubscribeIterator<K, V>(this.feed, this.cursor);
  }
}

class SubscribeIterator<K, V>
  implements AsyncIterator<MutationWithCursor<K, V>>
{
  private nextSeqWanted: number;
  /**
   * Subscribers that started from a real cursor get `CursorEvictedError`
   * when their resume point is dropped. Subscribers that started from
   * `null` ("from the oldest currently retained") have not committed to
   * any position yet, so we silently advance them to the new oldest on
   * eviction. Once they have yielded at least one mutation, eviction past
   * that point becomes a hard error.
   */
  private strictCursor: boolean;

  /** Current waiter, if iterator is suspended on `await`. */
  private waiter: (Waiter & { resolve: () => void }) | null = null;
  private done = false;

  constructor(
    private readonly feed: InMemoryChangeFeed<K, V>,
    cursor: Cursor | null,
  ) {
    this.nextSeqWanted = this.resolveStartSeq(cursor);
    this.strictCursor = cursor !== null;
  }

  async next(): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    if (this.done) return { done: true, value: undefined };

    while (!this.done) {
      // Eviction check (or soft re-anchor for null-cursor subscribers).
      const oldestRetainedSeq = this.feed._oldestSeq();
      if (
        oldestRetainedSeq !== null &&
        this.nextSeqWanted < oldestRetainedSeq
      ) {
        if (this.strictCursor) {
          this.done = true;
          throw new CursorEvictedError(encodeCursor(this.nextSeqWanted));
        }
        this.nextSeqWanted = oldestRetainedSeq;
      }

      const idx = this.feed._indexOfSeqAtLeast(this.nextSeqWanted);
      if (idx !== -1) {
        const entry = this.feed._entryAt(idx);
        const result: IteratorResult<MutationWithCursor<K, V>> = {
          done: false,
          value: {
            ...entry.mutation,
            cursor: encodeCursor(entry.seq),
          },
        };
        this.nextSeqWanted = entry.seq + 1;
        this.strictCursor = true;
        return result;
      }

      // Nothing yet at our position — wait for the next publish OR for
      // `return()` to short-circuit us.
      await new Promise<void>((resolve) => {
        const w: Waiter = { resolve };
        this.waiter = w;
        this.feed._addWaiter(w);
      });
      // Drop the reference; the publisher (or `return()`) already removed
      // it from the feed's set, but Set.delete is idempotent so it's safe
      // to remove twice.
      if (this.waiter !== null) {
        this.feed._removeWaiter(this.waiter);
        this.waiter = null;
      }
    }
    return { done: true, value: undefined };
  }

  async return(
    value?: MutationWithCursor<K, V>,
  ): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    this.done = true;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      this.feed._removeWaiter(w);
      // Resolve the pending `await` so the next() call (if any) unblocks
      // and observes `done === true`.
      w.resolve();
    }
    return { done: true, value: value as MutationWithCursor<K, V> | undefined };
  }

  async throw(
    err?: unknown,
  ): Promise<IteratorResult<MutationWithCursor<K, V>>> {
    this.done = true;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      this.feed._removeWaiter(w);
      w.resolve();
    }
    throw err;
  }

  private resolveStartSeq(cursor: Cursor | null): number {
    if (cursor === null) {
      // From the oldest currently retained mutation, OR — if the buffer
      // is empty — from the next sequence the publisher will assign.
      const oldest = this.feed._oldestSeq();
      return oldest !== null ? oldest : this.feed._nextSeq();
    }
    const seq = decodeCursor(cursor);
    // Resume AFTER the cursor's seq — caller already saw `seq`.
    return seq + 1;
  }
}

// --- Cursor codec ------------------------------------------------------------

function encodeCursor(seq: number): Cursor {
  return String(seq);
}

function decodeCursor(cursor: Cursor): number {
  // Permissive: accept any decimal-integer string. Anything else is a
  // programmer error from the consumer side; surface as a parse failure
  // (NOT a `CursorEvictedError` — that's for valid cursors that aged out).
  if (!/^-?\d+$/.test(cursor)) {
    throw new Error(`InMemoryChangeFeed: invalid cursor '${cursor}'`);
  }
  return Number.parseInt(cursor, 10);
}
