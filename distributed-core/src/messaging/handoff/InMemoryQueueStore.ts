/**
 * In-memory reference implementation of `QueueStore` (Phase F4-retrofit).
 *
 * Intended for tests and consumers that don't need durability across process
 * restarts. This is the default backing store for `HintedHandoffQueue` —
 * filesystem persistence is opt-in only.
 *
 * No I/O, no fsync. FIFO ordering is preserved by a plain array. All
 * methods complete synchronously; the `Promise` returns are for interface
 * conformance only.
 */

import type { QueueStore } from './QueueStore';
import type { Hint } from './HintedHandoffStore';

export class InMemoryQueueStore implements QueueStore {
  private readonly hints: Hint[] = [];

  /**
   * @param targetNodeId — the target peer this store buffers hints for.
   *   Stored only for diagnostics; the store does not enforce that appended
   *   hints match this id (the queue is responsible for routing).
   */
  constructor(public readonly targetNodeId: string) {}

  async append(hint: Hint): Promise<void> {
    this.hints.push(hint);
  }

  async size(): Promise<number> {
    return this.hints.length;
  }

  drain(): AsyncIterable<Hint> {
    // Snapshot the FIFO order at iteration start so concurrent appends
    // don't observably reorder the iteration.
    const snapshot = this.hints.slice();
    let i = 0;
    return {
      [Symbol.asyncIterator](): AsyncIterator<Hint> {
        return {
          async next(): Promise<IteratorResult<Hint>> {
            if (i >= snapshot.length) {
              return { done: true, value: undefined };
            }
            return { done: false, value: snapshot[i++] };
          },
        };
      },
    };
  }

  async ack(hintId: string): Promise<void> {
    const idx = this.hints.findIndex((h) => h.id === hintId);
    if (idx >= 0) this.hints.splice(idx, 1);
  }

  async nack(_hintId: string): Promise<void> {
    // The hint is still in `this.hints`; nothing to do.
  }
}
