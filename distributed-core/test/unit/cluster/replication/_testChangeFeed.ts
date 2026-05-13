/**
 * Local test helper — minimal in-memory ChangeFeed for C3's unit and
 * integration tests. Mirrors the B3 contract slice that C3 consumes.
 *
 * NOT a public export. Once B3 ships `InMemoryChangeFeed`, the C3 tests
 * should swap to it.
 */

import type {
  ChangeFeed,
  Cursor,
  Mutation,
  MutationWithCursor,
  PartitionId,
} from '../../../../src/cluster/replication/types';

interface QueuedItem<K, V> {
  readonly mutation: MutationWithCursor<K, V>;
}

/**
 * Minimal in-memory ChangeFeed. FIFO; emits to a single subscriber.
 * Cursors are stringified non-negative integers, so C3's lag computation
 * exits the "opaque" branch.
 */
export class TestInMemoryChangeFeed<K, V> implements ChangeFeed<K, V> {
  readonly partitionId: PartitionId;
  private nextSeq = 0;
  private buffer: QueuedItem<K, V>[] = [];
  private waiters: Array<(item: QueuedItem<K, V> | null) => void> = [];
  private closed = false;

  constructor(partitionId: PartitionId) {
    this.partitionId = partitionId;
  }

  publish(mutation: Mutation<K, V>): void {
    if (this.closed) return;
    const cursor: Cursor = String(this.nextSeq++);
    const withCursor: MutationWithCursor<K, V> = { ...mutation, cursor };
    const item: QueuedItem<K, V> = { mutation: withCursor };
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.buffer.push(item);
    }
  }

  subscribe(cursor: Cursor | null): AsyncIterable<MutationWithCursor<K, V>> {
    // Drop already-emitted entries up through `cursor` (resume semantics).
    const resumeAfter = cursor === null ? -1 : Number(cursor);
    const drop = this.buffer.findIndex(
      (i) => Number(i.mutation.cursor) > resumeAfter,
    );
    if (drop > 0) this.buffer.splice(0, drop);
    else if (drop === -1) this.buffer = [];
    return this.makeIterable();
  }

  /** Test helper — terminate any active subscribers. */
  close(): void {
    this.closed = true;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      w(null);
    }
  }

  private makeIterable(): AsyncIterable<MutationWithCursor<K, V>> {
    const self = this;
    return {
      [Symbol.asyncIterator](): AsyncIterator<MutationWithCursor<K, V>> {
        let done = false;
        let pendingWaiter: ((item: QueuedItem<K, V> | null) => void) | null = null;
        return {
          async next(): Promise<IteratorResult<MutationWithCursor<K, V>>> {
            if (done) return { value: undefined, done: true };
            if (self.buffer.length > 0) {
              const item = self.buffer.shift()!;
              return { value: item.mutation, done: false };
            }
            if (self.closed) return { value: undefined, done: true };
            const item = await new Promise<QueuedItem<K, V> | null>((resolve) => {
              pendingWaiter = resolve;
              self.waiters.push(resolve);
            });
            pendingWaiter = null;
            if (item === null) return { value: undefined, done: true };
            return { value: item.mutation, done: false };
          },
          async return(): Promise<IteratorResult<MutationWithCursor<K, V>>> {
            done = true;
            // Resolve any pending waiter with `null` so an in-flight `next()`
            // returns `{ done: true }`.
            if (pendingWaiter) {
              const idx = self.waiters.indexOf(pendingWaiter);
              if (idx >= 0) self.waiters.splice(idx, 1);
              pendingWaiter(null);
              pendingWaiter = null;
            }
            return { value: undefined, done: true };
          },
        };
      },
    };
  }
}
