/**
 * Phase C4 — Transaction sequencer interface and in-memory reference
 * implementation.
 *
 * The sequencer is the global ordering point in Calvin: every node
 * observes the same total order of transactions. Library ships:
 *
 *   - {@link TransactionSequencer} — interface
 *   - {@link LocalSequencer} — in-memory monotonic counter; correct
 *     for tests and single-node consumers, NOT distributed.
 *
 * Distributed deployments wire a Raft-backed sequencer (typically a
 * dedicated {@link import('../raft/multi/RaftGroup').RaftGroup} with
 * a `'tx-append'` command type). Per the foundation rule, the
 * library does not ship that wiring — consumer responsibility.
 */

import type { Transaction } from './types';

/**
 * Assigns a monotonic global order to transactions. Implementations
 * MUST guarantee that every replica observing the same sequence of
 * `append` calls receives the same order indices in the same order.
 */
export interface TransactionSequencer {
  /**
   * Append a transaction to the global order. Returns the order
   * index. Indices MUST be strictly monotonically increasing.
   */
  append(tx: Transaction<unknown>): Promise<number>;
}

/**
 * In-memory monotonic sequencer. Reference implementation only.
 *
 * - `append` returns 0, 1, 2, ... for sequential calls.
 * - `current` returns the NEXT-to-assign index (i.e. the count of
 *   appended transactions so far). After `append` returns N, the
 *   next call to `current` returns N+1.
 * - Concurrent appends are still totally ordered because the JS
 *   event loop serializes the synchronous body of `append`.
 *
 * NOT distributed. Single-node only.
 */
export class LocalSequencer implements TransactionSequencer {
  private next = 0;

  async append(_tx: Transaction<unknown>): Promise<number> {
    const order = this.next;
    this.next += 1;
    return order;
  }

  /**
   * Returns the next-to-assign order index. Equal to the total number
   * of appended transactions so far. Pure read — does not advance.
   */
  current(): number {
    return this.next;
  }
}
